import {
  Archive,
  ArchiveRestore,
  CalendarPlus,
  Clock,
  Crown,
  FolderInput,
  Forward,
  Layers,
  ListPlus,
  Mail,
  MailOpen,
  Pin,
  Printer,
  Reply,
  ReplyAll,
  ShieldAlert,
  ShieldCheck,
  Star,
  Trash2,
} from 'lucide-react-native';
import React, { useMemo } from 'react';

import {
  BulkActionBar,
  type BulkActionIconComponent,
  type BulkActionItem,
} from '@/surfaces';
import { useTheme } from '@/theme';

import { availableActionsForRole, type MailTriageActionKind } from './mail-queries';

export interface EmailBulkBarProps {
  readonly selectedCount: number;
  readonly totalCount: number;
  readonly folderRole?: string;
  readonly anyUnread: boolean;
  readonly allPinned: boolean;
  readonly allFlagged: boolean;
  readonly isOffline: boolean;
  readonly canEditViews: boolean;
  readonly currentMailViewName?: string;
  readonly currentMailViewSupportsOverrides?: boolean;
  /** True when the list is grouped by conversation (uses `"conversation"`/`"conversations"` label). */
  readonly conversationMode?: boolean;
  /** Subject of the selected message/conversation when `selectedCount === 1`. */
  readonly singleSubject?: string;
  /** True when the single selected item has a sender address eligible for Mail VIP. */
  readonly singleHasSender?: boolean;
  /** True when the single selected item's sender is currently a Mail VIP. */
  readonly singleSenderIsVip?: boolean;
  readonly onClearSelection: () => void;
  readonly onSelectAll: () => void;
  readonly onAction: (actionKind: MailTriageActionKind) => void;
  readonly onOpenViewsPicker?: () => void;
  readonly onRemoveFromCurrentView?: () => void;
  readonly onSingleReply?: () => void;
  readonly onSingleReplyAll?: () => void;
  readonly onSingleForward?: () => void;
  readonly onSingleAddToTasks?: () => void;
  readonly onSingleAddToCalendar?: () => void;
  readonly onSingleToggleVip?: () => void;
  readonly onSinglePrint?: () => void;
}

interface BulkPrimarySlot {
  readonly actionKind: MailTriageActionKind;
  readonly label: string;
  readonly onlineOnly?: boolean;
  readonly tone?: 'default' | 'danger';
}

function iconForTriageAction(actionKind: MailTriageActionKind): BulkActionIconComponent {
  switch (actionKind) {
    case 'archive':
      return Archive;
    case 'move_to_inbox':
      return ArchiveRestore;
    case 'not_spam':
      return ShieldCheck;
    case 'spam':
      return ShieldAlert;
    case 'trash':
    case 'delete':
      return Trash2;
    case 'mark_read':
      return MailOpen;
    case 'mark_unread':
      return Mail;
    case 'pin':
    case 'unpin':
      return Pin;
    case 'star':
    case 'unstar':
      return Star;
    case 'snooze':
      return Clock;
    case 'move':
      return FolderInput;
  }
}

/**
 * Bottom-docked Mail multi-select action bar built on shared `BulkActionBar` (ADR-0038):
 * - Clear (`X`) + selection count + `Select all` + 3 contextual primary icon slots + `⋯` overflow.
 * - Single selection (`scope: 'single'`) mirrors `EmailThreadView` parity (`Reply`, `Reply all`,
 *   `Forward`, `Add to Tasks`, `Add to Calendar`, `Mark/Remove VIP`, `Print`) alongside triage actions.
 * - Batch selection (`scope: 'both'`) narrows cleanly to valid multi-item triage operations.
 * - Explicitly omits web-only `Create rule…` and enforces online-only gating on `Delete forever`.
 */
export function EmailBulkBar({
  selectedCount,
  totalCount,
  folderRole,
  anyUnread,
  allPinned,
  allFlagged,
  isOffline,
  canEditViews,
  currentMailViewName,
  currentMailViewSupportsOverrides = false,
  conversationMode = false,
  singleSubject,
  singleHasSender = false,
  singleSenderIsVip = false,
  onClearSelection,
  onSelectAll,
  onAction,
  onOpenViewsPicker,
  onRemoveFromCurrentView,
  onSingleReply,
  onSingleReplyAll,
  onSingleForward,
  onSingleAddToTasks,
  onSingleAddToCalendar,
  onSingleToggleVip,
  onSinglePrint,
}: EmailBulkBarProps) {
  const { theme } = useTheme();
  const { colors } = theme;
  const statusWarnColor = colors.statusWarn;

  const allowed = useMemo(() => availableActionsForRole(folderRole), [folderRole]);
  const readAction: MailTriageActionKind = anyUnread ? 'mark_read' : 'mark_unread';
  const pinAction: MailTriageActionKind = allPinned ? 'unpin' : 'pin';
  const starAction: MailTriageActionKind = allFlagged ? 'unstar' : 'star';

  const primarySlots = useMemo<readonly BulkPrimarySlot[]>(() => {
    const first: BulkPrimarySlot =
      folderRole === 'archive'
        ? { actionKind: 'move_to_inbox', label: 'Move to Inbox' }
        : folderRole === 'spam'
          ? { actionKind: 'not_spam', label: 'Not spam' }
          : folderRole === 'trash'
            ? { actionKind: 'move_to_inbox', label: 'Move to Inbox' }
            : folderRole === 'sent' || folderRole === 'drafts'
              ? { actionKind: starAction, label: allFlagged ? 'Unstar' : 'Star' }
              : { actionKind: 'archive', label: 'Archive' };

    const second: BulkPrimarySlot =
      folderRole === 'trash' || folderRole === 'spam'
        ? {
            actionKind: 'delete',
            label: 'Delete permanently',
            onlineOnly: true,
            tone: 'danger',
          }
        : { actionKind: 'trash', label: 'Trash', tone: 'danger' };

    const third: BulkPrimarySlot = {
      actionKind: readAction,
      label: anyUnread ? 'Mark read' : 'Mark unread',
    };

    return [first, second, third];
  }, [allFlagged, anyUnread, folderRole, readAction, starAction]);

  const primaryKinds = useMemo(
    () => new Set<MailTriageActionKind>(primarySlots.map((slot) => slot.actionKind)),
    [primarySlots],
  );

  const actions = useMemo<readonly BulkActionItem[]>(() => {
    const list: BulkActionItem[] = [];

    // 3 contextual primary icon buttons
    for (const slot of primarySlots) {
      const disabled = Boolean(slot.onlineOnly && isOffline);
      list.push({
        id: `primary-${slot.actionKind}`,
        scope: 'both',
        placement: 'primary',
        label: slot.label,
        accessibilityLabel: disabled ? `${slot.label} (online only)` : slot.label,
        icon: iconForTriageAction(slot.actionKind),
        tone: slot.tone,
        destructive: slot.tone === 'danger',
        disabled,
        testID: `email-bulk-primary-${slot.actionKind}`,
        onPress: () => onAction(slot.actionKind),
      });
    }

    // Single-selection detail parity (`scope: 'single'`)
    if (onSingleReply) {
      list.push({
        id: 'reply',
        scope: 'single',
        placement: 'overflow',
        label: 'Reply',
        icon: Reply,
        testID: 'email-bulk-overflow-reply',
        onPress: onSingleReply,
      });
    }
    if (onSingleReplyAll) {
      list.push({
        id: 'reply-all',
        scope: 'single',
        placement: 'overflow',
        label: 'Reply all',
        icon: ReplyAll,
        testID: 'email-bulk-overflow-reply-all',
        onPress: onSingleReplyAll,
      });
    }
    if (onSingleForward) {
      list.push({
        id: 'forward',
        scope: 'single',
        placement: 'overflow',
        label: 'Forward',
        icon: Forward,
        testID: 'email-bulk-overflow-forward',
        onPress: onSingleForward,
      });
    }
    if (onSingleAddToTasks) {
      list.push({
        id: 'add-to-tasks',
        scope: 'single',
        placement: 'overflow',
        label: 'Add to Tasks',
        icon: ListPlus,
        testID: 'email-bulk-overflow-add-to-tasks',
        onPress: onSingleAddToTasks,
      });
    }
    if (onSingleAddToCalendar) {
      list.push({
        id: 'add-to-calendar',
        scope: 'single',
        placement: 'overflow',
        label: 'Add to Calendar',
        icon: CalendarPlus,
        testID: 'email-bulk-overflow-add-to-calendar',
        onPress: onSingleAddToCalendar,
      });
    }
    if (onSingleToggleVip && singleHasSender) {
      list.push({
        id: 'vip',
        scope: 'single',
        placement: 'overflow',
        label: singleSenderIsVip ? 'Remove from VIP' : 'Mark as VIP',
        disabled: isOffline,
        detail: isOffline ? 'Needs connection' : undefined,
        renderIcon: ({ size, color }) => (
          <Crown
            size={size}
            color={!isOffline && singleSenderIsVip ? statusWarnColor : color}
            strokeWidth={1.85}
          />
        ),
        testID: 'email-bulk-overflow-vip',
        onPress: onSingleToggleVip,
      });
    }
    if (onSinglePrint) {
      list.push({
        id: 'print',
        scope: 'single',
        placement: 'overflow',
        label: 'Print',
        icon: Printer,
        testID: 'email-bulk-overflow-print',
        onPress: onSinglePrint,
      });
    }

    // Batch / shared overflow triage actions (`scope: 'both'`)
    if (!primaryKinds.has(pinAction)) {
      list.push({
        id: pinAction,
        scope: 'both',
        placement: 'overflow',
        label: allPinned ? 'Unpin' : 'Pin',
        icon: Pin,
        testID: `email-bulk-overflow-${pinAction}`,
        onPress: () => onAction(pinAction),
      });
    }
    if (!primaryKinds.has(starAction)) {
      list.push({
        id: starAction,
        scope: 'both',
        placement: 'overflow',
        label: allFlagged ? 'Unstar' : 'Star',
        icon: Star,
        testID: `email-bulk-overflow-${starAction}`,
        onPress: () => onAction(starAction),
      });
    }
    if (allowed.has('snooze') && !primaryKinds.has('snooze')) {
      list.push({
        id: 'snooze',
        scope: 'both',
        placement: 'overflow',
        label: 'Snooze…',
        icon: Clock,
        testID: 'email-bulk-overflow-snooze',
        onPress: () => onAction('snooze'),
      });
    }
    if (allowed.has('move')) {
      list.push({
        id: 'move',
        scope: 'both',
        placement: 'overflow',
        label: 'Move to folder…',
        icon: FolderInput,
        testID: 'email-bulk-overflow-move',
        onPress: () => onAction('move'),
      });
    }
    if (canEditViews && onOpenViewsPicker) {
      list.push({
        id: 'views',
        scope: 'both',
        placement: 'overflow',
        label: 'Mail Views…',
        icon: Layers,
        testID: 'email-bulk-overflow-views',
        onPress: onOpenViewsPicker,
      });
    }
    if (
      currentMailViewSupportsOverrides &&
      currentMailViewName &&
      onRemoveFromCurrentView
    ) {
      list.push({
        id: 'remove-view',
        scope: 'both',
        placement: 'overflow',
        label: `Remove from ${currentMailViewName}`,
        renderIcon: ({ size }) => (
          <Layers size={size} color={statusWarnColor} strokeWidth={1.85} />
        ),
        testID: 'email-bulk-overflow-remove-view',
        onPress: onRemoveFromCurrentView,
      });
    }
    if (allowed.has('spam') && !primaryKinds.has('spam')) {
      list.push({
        id: 'spam',
        scope: 'both',
        placement: 'overflow',
        label: 'Report spam',
        icon: ShieldAlert,
        tone: 'danger',
        destructive: true,
        testID: 'email-bulk-overflow-spam',
        onPress: () => onAction('spam'),
      });
    }
    if (allowed.has('delete') && !primaryKinds.has('delete')) {
      list.push({
        id: 'delete',
        scope: 'both',
        placement: 'overflow',
        label: isOffline ? 'Delete permanently (online only)' : 'Delete permanently',
        icon: Trash2,
        tone: 'danger',
        destructive: true,
        disabled: isOffline,
        testID: 'email-bulk-overflow-delete',
        onPress: () => onAction('delete'),
      });
    }

    return list;
  }, [
    allFlagged,
    allPinned,
    allowed,
    canEditViews,
    currentMailViewName,
    currentMailViewSupportsOverrides,
    isOffline,
    onAction,
    onOpenViewsPicker,
    onRemoveFromCurrentView,
    onSingleAddToCalendar,
    onSingleAddToTasks,
    onSingleForward,
    onSinglePrint,
    onSingleReply,
    onSingleReplyAll,
    onSingleToggleVip,
    pinAction,
    primaryKinds,
    primarySlots,
    singleHasSender,
    singleSenderIsVip,
    starAction,
    statusWarnColor,
  ]);

  const overflowTitle =
    selectedCount === 1 && singleSubject?.trim()
      ? singleSubject.trim()
      : `${selectedCount} selected`;

  return (
    <BulkActionBar
      testID="email-bulk-bar"
      selectedCount={selectedCount}
      totalCount={totalCount}
      actions={actions}
      onClear={onClearSelection}
      onSelectAll={onSelectAll}
      itemLabel={
        conversationMode
          ? { singular: 'conversation', plural: 'conversations' }
          : { singular: 'message', plural: 'messages' }
      }
      selectAllAccessibilityLabel={
        conversationMode
          ? 'Select all visible conversations'
          : 'Select all visible messages'
      }
      overflowTitle={overflowTitle}
      overflowAccessibilityLabel="More actions"
    />
  );
}
