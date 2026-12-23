import {
  CalendarPlus,
  Copy,
  Crown,
  FolderInput,
  ListPlus,
  Mail,
  MessageSquare,
  Pencil,
  Phone,
  Share2,
  Trash2,
  Users,
} from 'lucide-react-native';
import React, { useMemo, useState } from 'react';
import { StyleSheet, View } from 'react-native';

import {
  ActionSheet,
  BulkActionBar,
  type ActionSheetAction,
  type BulkActionItem,
} from '@/surfaces';

import {
  OFFLINE_CONTACTS_EDIT_MESSAGE,
  buildPhoneTelUrl,
  evaluateBulkSelectionGuards,
  formatContactDisplayName,
  isValidEmailAddress,
  type AddressBook,
  type ContactSummary,
  type GroupSummary,
} from './contacts-queries';

type ActivePicker = 'copy' | 'move' | 'group' | null;

export interface ContactsBulkBarProps {
  readonly selectedContacts: readonly ContactSummary[];
  /** Total selectable contacts in the current view (shows `Select all` while `selected < total`). */
  readonly totalCount?: number;
  /** Optional override for the `Select all` label (e.g. `"Select 100 loaded"` when paged). */
  readonly selectAllLabel?: string;
  /** Optional override for the count label (e.g. `"100 of 2000 selected"` when paged). */
  readonly countLabel?: string;
  readonly books: readonly AddressBook[];
  readonly groupsByBook: Readonly<Record<string, readonly GroupSummary[]>>;
  readonly busy: boolean;
  readonly isOffline?: boolean;
  /** Enables offline Delete (queued with `· Offline` cancel-by-ID Undo) when `PendingChangesEngine` is available. */
  readonly canDeleteOffline?: boolean;
  /** Whether a Mail account is connected (shows `Mail VIP` in single-selection parity). */
  readonly showMailVip?: boolean;
  /** Whether the single selected contact is currently a Mail VIP. */
  readonly singleIsVip?: boolean;
  readonly onSelectAll?: () => void;
  readonly onCallSingle?: (contact: ContactSummary) => void | Promise<void>;
  readonly onMessageSingle?: (contact: ContactSummary) => void | Promise<void>;
  readonly onEmailSingle?: (contact: ContactSummary) => void | Promise<void>;
  readonly onEditSingle?: (contact: ContactSummary) => void | Promise<void>;
  readonly onAddToTasksSingle?: (contact: ContactSummary) => void | Promise<void>;
  readonly onAddToCalendarSingle?: (contact: ContactSummary) => void | Promise<void>;
  readonly onToggleMailVipSingle?: (contact: ContactSummary) => void | Promise<void>;
  readonly onEmailSelected?: (contacts: readonly ContactSummary[]) => void | Promise<void>;
  readonly onExportVCard?: (contacts: readonly ContactSummary[]) => void | Promise<void>;
  readonly onCopyToBook: (destinationBookId: string) => void | Promise<void>;
  readonly onMoveToBook: (destinationBookId: string) => void | Promise<void>;
  readonly onAddToGroup: (group: GroupSummary) => void | Promise<void>;
  readonly onDelete: () => void | Promise<void>;
  readonly onClearSelection: () => void;
  readonly testID?: string;
}

/**
 * Multi-select action tray for Contacts built on shared `BulkActionBar` (ADR-0038 §3):
 * - Includes `Select all`, clear button, count, primary icon slots, and `⋯` overflow
 * - Single selection (`scope: 'single'`) mirrors Contact detail parity:
 *   `Call`, `Message`, `Email`, `Edit`, `Add to Tasks`, `Add to Calendar`,
 *   `Mail VIP`, `Copy…`, `Move…`, `Group…`, `Export .vcf`, and `Delete`
 * - Batch selection (`scope: 'batch' | 'both'`) narrows cleanly to multi-contact actions:
 *   `Email selected`, `Move…`, `Delete`, `Copy…`, `Group…`, and batch `Export .vcf`
 * - Copy / Move / Group destination choosers present via shared `ActionSheet`
 * - Intentionally omits manual Contact Merge (web-only in v1)
 */
export function ContactsBulkBar({
  selectedContacts,
  totalCount,
  selectAllLabel,
  countLabel,
  books,
  groupsByBook,
  busy,
  isOffline = false,
  canDeleteOffline = false,
  showMailVip = false,
  singleIsVip = false,
  onSelectAll,
  onCallSingle,
  onMessageSingle,
  onEmailSingle,
  onEditSingle,
  onAddToTasksSingle,
  onAddToCalendarSingle,
  onToggleMailVipSingle,
  onEmailSelected,
  onExportVCard,
  onCopyToBook,
  onMoveToBook,
  onAddToGroup,
  onDelete,
  onClearSelection,
  testID = 'contacts-bulk-bar',
}: ContactsBulkBarProps) {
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

  const single = selectedContacts.length === 1 ? selectedContacts[0]! : null;
  const singleHasPhone = Boolean(single?.phone && buildPhoneTelUrl(single.phone));
  const singleHasEmail = Boolean(single?.email && isValidEmailAddress(single.email));
  const singleBook = single ? booksById.get(single.address_book_id) : undefined;
  const singleWritable = singleBook ? singleBook.writable : true;
  const emailableCount = useMemo(
    () => selectedContacts.filter((c) => Boolean(c.email && isValidEmailAddress(c.email))).length,
    [selectedContacts],
  );

  const offlineDetail = isOffline ? OFFLINE_CONTACTS_EDIT_MESSAGE : undefined;
  const canCopyNow = guards.canCopy && !isOffline;
  const canMoveNow = guards.canMove && !isOffline;
  const canAddToGroupNow = guards.canAddToGroup && !isOffline;
  const canDeleteNow = guards.canDelete && (!isOffline || canDeleteOffline);

  const actions = useMemo<BulkActionItem[]>(() => {
    const list: BulkActionItem[] = [
      // --- Single-selection primary bar (mirrors detail quick-action bar) ---
      {
        id: 'call',
        scope: 'single',
        placement: 'primary',
        label: 'Call',
        icon: Phone,
        visible: Boolean(single && onCallSingle),
        disabled: !singleHasPhone,
        detail: !singleHasPhone ? 'No phone number' : undefined,
        testID: 'contacts-bulk-call',
        onPress: () => {
          if (single && onCallSingle) {
            return onCallSingle(single);
          }
        },
      },
      {
        id: 'message',
        scope: 'single',
        placement: 'primary',
        label: 'Message',
        icon: MessageSquare,
        visible: Boolean(single && onMessageSingle),
        disabled: !singleHasPhone,
        detail: !singleHasPhone ? 'No phone number' : undefined,
        testID: 'contacts-bulk-message',
        onPress: () => {
          if (single && onMessageSingle) {
            return onMessageSingle(single);
          }
        },
      },
      {
        id: 'email',
        scope: 'single',
        placement: 'primary',
        label: 'Email',
        icon: Mail,
        visible: Boolean(single && onEmailSingle),
        disabled: !singleHasEmail,
        detail: !singleHasEmail ? 'No email address' : undefined,
        testID: 'contacts-bulk-email',
        onPress: () => {
          if (single && onEmailSingle) {
            return onEmailSingle(single);
          }
        },
      },
      // --- Batch primary bar ---
      {
        id: 'email-selected',
        scope: 'batch',
        placement: 'primary',
        label: 'Email selected',
        icon: Mail,
        visible: Boolean(onEmailSelected),
        disabled: emailableCount === 0,
        detail: emailableCount === 0 ? 'No email addresses' : undefined,
        testID: 'contacts-bulk-email-selected',
        onPress: () => {
          if (onEmailSelected) {
            return onEmailSelected(selectedContacts);
          }
        },
      },
      {
        id: 'move',
        scope: 'both',
        placement: single ? 'overflow' : 'primary',
        label: 'Move…',
        icon: FolderInput,
        disabled: !canMoveNow,
        detail: !guards.canMove ? (guards.moveDisabledReason ?? undefined) : offlineDetail,
        accessibilityLabel: 'Move to Address Book…',
        accessibilityHint: guards.moveDisabledReason ?? undefined,
        testID: 'contacts-bulk-move',
        onPress: () => setActivePicker('move'),
      },
      {
        id: 'delete',
        scope: 'both',
        placement: single ? 'overflow' : 'primary',
        label: 'Move to Trash',
        icon: Trash2,
        tone: 'danger',
        destructive: true,
        disabled: !canDeleteNow,
        detail: !guards.canDelete
          ? (guards.deleteDisabledReason ?? undefined)
          : isOffline && !canDeleteOffline
            ? offlineDetail
            : undefined,
        accessibilityLabel: 'Move selected contacts to Trash',
        accessibilityHint: guards.deleteDisabledReason ?? undefined,
        testID: 'contacts-bulk-delete',
        onPress: () => {
          setActivePicker(null);
          return onDelete();
        },
      },
      // --- Single-selection overflow parity ---
      {
        id: 'edit',
        scope: 'single',
        placement: 'overflow',
        label: 'Edit',
        icon: Pencil,
        visible: Boolean(single && onEditSingle && singleWritable),
        disabled: isOffline,
        detail: offlineDetail,
        testID: 'contacts-bulk-edit',
        onPress: () => {
          if (single && onEditSingle) {
            return onEditSingle(single);
          }
        },
      },
      {
        id: 'add-to-tasks',
        scope: 'single',
        placement: 'overflow',
        label: 'Add to Tasks',
        icon: ListPlus,
        visible: Boolean(single && onAddToTasksSingle),
        testID: 'contacts-bulk-add-to-tasks',
        onPress: () => {
          if (single && onAddToTasksSingle) {
            return onAddToTasksSingle(single);
          }
        },
      },
      {
        id: 'add-to-calendar',
        scope: 'single',
        placement: 'overflow',
        label: 'Add to Calendar',
        detail: 'Schedule meeting',
        icon: CalendarPlus,
        visible: Boolean(single && onAddToCalendarSingle),
        testID: 'contacts-bulk-add-to-calendar',
        onPress: () => {
          if (single && onAddToCalendarSingle) {
            return onAddToCalendarSingle(single);
          }
        },
      },
      {
        id: 'mail-vip',
        scope: 'single',
        placement: 'overflow',
        label: singleIsVip ? 'Remove Mail VIP' : 'Mail VIP',
        icon: Crown,
        visible: Boolean(single && showMailVip && onToggleMailVipSingle),
        disabled: isOffline,
        detail: offlineDetail,
        testID: 'contacts-bulk-mail-vip',
        onPress: () => {
          if (single && onToggleMailVipSingle) {
            return onToggleMailVipSingle(single);
          }
        },
      },
      // --- Shared / Batch overflow actions ---
      {
        id: 'copy',
        scope: 'both',
        placement: 'overflow',
        label: 'Copy…',
        icon: Copy,
        disabled: !canCopyNow,
        detail: offlineDetail,
        accessibilityLabel: 'Copy to Address Book…',
        testID: 'contacts-bulk-copy',
        onPress: () => setActivePicker('copy'),
      },
      {
        id: 'group',
        scope: 'both',
        placement: 'overflow',
        label: 'Group…',
        icon: Users,
        disabled: !canAddToGroupNow,
        detail: !guards.canAddToGroup
          ? (guards.addToGroupDisabledReason ?? undefined)
          : offlineDetail,
        accessibilityLabel: 'Add to Group…',
        accessibilityHint: guards.addToGroupDisabledReason ?? undefined,
        testID: 'contacts-bulk-add-to-group',
        onPress: () => setActivePicker('group'),
      },
      {
        id: 'export-vcf',
        scope: 'both',
        placement: 'overflow',
        label: 'Export .vcf',
        icon: Share2,
        visible: Boolean(onExportVCard),
        disabled: isOffline,
        detail: offlineDetail,
        testID: 'contacts-bulk-export-vcf',
        onPress: () => {
          if (onExportVCard) {
            return onExportVCard(selectedContacts);
          }
        },
      },
    ];
    return list;
  }, [
    canAddToGroupNow,
    canCopyNow,
    canDeleteNow,
    canDeleteOffline,
    canMoveNow,
    emailableCount,
    guards.addToGroupDisabledReason,
    guards.canAddToGroup,
    guards.canDelete,
    guards.canMove,
    guards.deleteDisabledReason,
    guards.moveDisabledReason,
    isOffline,
    offlineDetail,
    onAddToCalendarSingle,
    onAddToTasksSingle,
    onCallSingle,
    onDelete,
    onEditSingle,
    onEmailSelected,
    onEmailSingle,
    onExportVCard,
    onMessageSingle,
    onToggleMailVipSingle,
    selectedContacts,
    showMailVip,
    single,
    singleHasEmail,
    singleHasPhone,
    singleIsVip,
    singleWritable,
  ]);

  const pickerActions = useMemo<ActionSheetAction[]>(() => {
    if (activePicker === 'group') {
      return singleBookGroups.map((group) => ({
        id: group.id,
        testID: `contacts-bulk-picker-group-${group.id}`,
        label: group.name,
        icon: Users,
        accessibilityLabel: `Add to ${group.name}`,
        onPress: () => {
          setActivePicker(null);
          void onAddToGroup(group);
        },
      }));
    }
    if (activePicker === 'copy' || activePicker === 'move') {
      const mode = activePicker;
      return writableBooks.map((book) => ({
        id: book.id,
        testID: `contacts-bulk-picker-book-${book.id}`,
        label: book.name,
        renderIcon: () => <View style={[styles.bookDot, { backgroundColor: book.color }]} />,
        accessibilityLabel: mode === 'copy' ? `Copy to ${book.name}` : `Move to ${book.name}`,
        onPress: () => {
          setActivePicker(null);
          if (mode === 'copy') {
            void onCopyToBook(book.id);
          } else {
            void onMoveToBook(book.id);
          }
        },
      }));
    }
    return [];
  }, [activePicker, onAddToGroup, onCopyToBook, onMoveToBook, singleBookGroups, writableBooks]);

  if (guards.selectedCount === 0) {
    return null;
  }

  const subtitle = guards.addToGroupDisabledReason ?? guards.moveDisabledReason ?? null;
  const overflowTitle = single
    ? formatContactDisplayName(single, 'first')
    : `${guards.selectedCount} contacts selected`;

  const pickerTitle =
    activePicker === 'copy'
      ? 'Copy to Address Book…'
      : activePicker === 'move'
        ? 'Move to Address Book…'
        : 'Add to Group…';

  const pickerSubtitle =
    activePicker === 'group' && singleBookGroups.length === 0
      ? 'No Contact Groups in this Address Book yet.'
      : (activePicker === 'copy' || activePicker === 'move') && writableBooks.length === 0
        ? 'No writable Address Books available.'
        : undefined;

  return (
    <>
      <BulkActionBar
        testID={testID}
        selectedCount={guards.selectedCount}
        totalCount={totalCount}
        countLabel={countLabel}
        selectAllLabel={selectAllLabel}
        actions={actions}
        onClear={() => {
          setActivePicker(null);
          onClearSelection();
        }}
        onSelectAll={onSelectAll}
        busy={busy}
        itemLabel={{ singular: 'contact', plural: 'contacts' }}
        subtitle={subtitle}
        overflowTitle={overflowTitle}
      />

      <ActionSheet
        visible={activePicker !== null}
        title={pickerTitle}
        subtitle={pickerSubtitle}
        actions={pickerActions}
        showCancel
        onDismiss={() => setActivePicker(null)}
        testID={`${testID}-picker`}
      />
    </>
  );
}

const styles = StyleSheet.create({
  bookDot: {
    width: 10,
    height: 10,
    borderRadius: 5,
  },
});
