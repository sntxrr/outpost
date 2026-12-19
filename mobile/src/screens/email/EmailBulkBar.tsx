import {
  Archive,
  ArchiveRestore,
  CheckSquare,
  Clock,
  Ellipsis,
  FolderInput,
  Layers,
  Mail,
  MailOpen,
  Pin,
  ShieldAlert,
  ShieldCheck,
  Star,
  Trash2,
  X,
} from 'lucide-react-native';
import React, { useMemo, useState } from 'react';
import { Modal, Pressable, StyleSheet, Text, View } from 'react-native';

import { shadowTokenToStyle } from '@/surfaces';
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
  readonly onClearSelection: () => void;
  readonly onSelectAll: () => void;
  readonly onAction: (actionKind: MailTriageActionKind) => void;
  readonly onOpenViewsPicker?: () => void;
  readonly onRemoveFromCurrentView?: () => void;
}

interface BulkPrimarySlot {
  readonly actionKind: MailTriageActionKind;
  readonly label: string;
  readonly onlineOnly?: boolean;
  readonly tone?: 'default' | 'danger';
}

function renderBulkIcon(actionKind: MailTriageActionKind, color: string) {
  const size = 18;
  const strokeWidth = 1.85;
  switch (actionKind) {
    case 'archive':
      return <Archive size={size} color={color} strokeWidth={strokeWidth} />;
    case 'move_to_inbox':
      return <ArchiveRestore size={size} color={color} strokeWidth={strokeWidth} />;
    case 'not_spam':
      return <ShieldCheck size={size} color={color} strokeWidth={strokeWidth} />;
    case 'spam':
      return <ShieldAlert size={size} color={color} strokeWidth={strokeWidth} />;
    case 'trash':
    case 'delete':
      return <Trash2 size={size} color={color} strokeWidth={strokeWidth} />;
    case 'mark_read':
      return <MailOpen size={size} color={color} strokeWidth={strokeWidth} />;
    case 'mark_unread':
      return <Mail size={size} color={color} strokeWidth={strokeWidth} />;
    case 'pin':
    case 'unpin':
      return <Pin size={size} color={color} strokeWidth={strokeWidth} />;
    case 'star':
    case 'unstar':
      return <Star size={size} color={color} strokeWidth={strokeWidth} />;
    case 'snooze':
      return <Clock size={size} color={color} strokeWidth={strokeWidth} />;
    case 'move':
      return <FolderInput size={size} color={color} strokeWidth={strokeWidth} />;
  }
}

/**
 * Gmail-style multi-select bulk bar:
 * - Selection counter + Clear (`X`) + Select all toggle
 * - 3 primary contextual icon buttons + `⋯` overflow menu
 * - Explicitly omits web-only `Create rule…`
 * - Enforces online-only gating on `Delete forever`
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
  onClearSelection,
  onSelectAll,
  onAction,
  onOpenViewsPicker,
  onRemoveFromCurrentView,
}: EmailBulkBarProps) {
  const { theme } = useTheme();
  const { colors, radii, shadows, spacing, typography } = theme;
  const [overflowOpen, setOverflowOpen] = useState(false);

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
            label: 'Delete forever',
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

  const triggerOverflowAction = (actionKind: MailTriageActionKind) => {
    setOverflowOpen(false);
    onAction(actionKind);
  };

  return (
    <View
      testID="email-bulk-bar"
      accessibilityRole="toolbar"
      accessibilityLabel={`${selectedCount} messages selected`}
      style={[
        styles.bar,
        {
          backgroundColor: colors.bgElevated,
          borderBottomColor: colors.borderHairline,
          paddingHorizontal: spacing.sm,
        },
      ]}
    >
      <View style={styles.leftCluster}>
        <Pressable
          testID="email-bulk-clear"
          onPress={onClearSelection}
          accessibilityRole="button"
          accessibilityLabel="Clear selection"
          style={({ pressed }) => [
            styles.iconButton,
            { borderRadius: radii.sm },
            pressed && { backgroundColor: colors.bgHover },
          ]}
        >
          <X size={18} color={colors.textPrimary} strokeWidth={2} />
        </Pressable>

        <Text
          testID="email-bulk-count"
          numberOfLines={1}
          style={[typography.bodyMedium, styles.countText, { color: colors.textPrimary }]}
        >
          {`${selectedCount} selected`}
        </Text>

        {totalCount > selectedCount ? (
          <Pressable
            testID="email-bulk-select-all"
            onPress={onSelectAll}
            accessibilityRole="button"
            accessibilityLabel="Select all visible messages"
            style={({ pressed }) => [
              styles.selectAllBtn,
              { borderRadius: radii.xs },
              pressed && { backgroundColor: colors.bgHover },
            ]}
          >
            <CheckSquare size={14} color={colors.accentText} strokeWidth={1.9} />
            <Text style={[typography.caption, { color: colors.accentText, fontWeight: '600' }]}>
              All
            </Text>
          </Pressable>
        ) : null}
      </View>

      <View style={styles.actionsCluster}>
        {primarySlots.map((slot) => {
          const disabled = Boolean(slot.onlineOnly && isOffline);
          const tint =
            slot.tone === 'danger' ? colors.statusErr : colors.textPrimary;
          return (
            <Pressable
              key={slot.actionKind}
              testID={`email-bulk-primary-${slot.actionKind}`}
              disabled={disabled}
              onPress={() => onAction(slot.actionKind)}
              accessibilityRole="button"
              accessibilityLabel={
                disabled ? `${slot.label} (online only)` : slot.label
              }
              accessibilityState={{ disabled }}
              style={({ pressed }) => [
                styles.iconButton,
                { borderRadius: radii.sm, opacity: disabled ? 0.4 : 1 },
                pressed && { backgroundColor: colors.bgHover },
              ]}
            >
              {renderBulkIcon(slot.actionKind, tint)}
            </Pressable>
          );
        })}

        <Pressable
          testID="email-bulk-overflow-trigger"
          onPress={() => setOverflowOpen(true)}
          accessibilityRole="button"
          accessibilityLabel="More bulk actions"
          style={({ pressed }) => [
            styles.iconButton,
            { borderRadius: radii.sm },
            pressed && { backgroundColor: colors.bgHover },
          ]}
        >
          <Ellipsis size={18} color={colors.textPrimary} strokeWidth={2} />
        </Pressable>
      </View>

      <Modal
        visible={overflowOpen}
        transparent
        animationType="fade"
        onRequestClose={() => setOverflowOpen(false)}
      >
        <Pressable
          testID="email-bulk-overflow-backdrop"
          onPress={() => setOverflowOpen(false)}
          style={[styles.modalBackdrop, { backgroundColor: colors.overlayScrim }]}
        >
          <View
            testID="email-bulk-overflow-menu"
            style={[
              styles.overflowSheet,
              {
                backgroundColor: colors.bgElevated,
                borderColor: colors.borderHairline,
                borderRadius: radii.md,
              },
              shadowTokenToStyle(shadows.shadowOverlay),
            ]}
          >
            {!primaryKinds.has(pinAction) ? (
              <Pressable
                testID={`email-bulk-overflow-${pinAction}`}
                onPress={() => triggerOverflowAction(pinAction)}
                accessibilityRole="button"
                style={({ pressed }) => [
                  styles.menuRow,
                  pressed && { backgroundColor: colors.bgHover },
                ]}
              >
                <Pin size={16} color={colors.textSecondary} strokeWidth={1.85} />
                <Text style={[typography.body, { color: colors.textPrimary }]}>
                  {allPinned ? 'Unpin' : 'Pin'}
                </Text>
              </Pressable>
            ) : null}

            {!primaryKinds.has(starAction) ? (
              <Pressable
                testID={`email-bulk-overflow-${starAction}`}
                onPress={() => triggerOverflowAction(starAction)}
                accessibilityRole="button"
                style={({ pressed }) => [
                  styles.menuRow,
                  pressed && { backgroundColor: colors.bgHover },
                ]}
              >
                <Star size={16} color={colors.textSecondary} strokeWidth={1.85} />
                <Text style={[typography.body, { color: colors.textPrimary }]}>
                  {allFlagged ? 'Unstar' : 'Star'}
                </Text>
              </Pressable>
            ) : null}

            {allowed.has('snooze') && !primaryKinds.has('snooze') ? (
              <Pressable
                testID="email-bulk-overflow-snooze"
                onPress={() => triggerOverflowAction('snooze')}
                accessibilityRole="button"
                style={({ pressed }) => [
                  styles.menuRow,
                  pressed && { backgroundColor: colors.bgHover },
                ]}
              >
                <Clock size={16} color={colors.textSecondary} strokeWidth={1.85} />
                <Text style={[typography.body, { color: colors.textPrimary }]}>
                  Snooze…
                </Text>
              </Pressable>
            ) : null}

            {allowed.has('move') ? (
              <Pressable
                testID="email-bulk-overflow-move"
                onPress={() => triggerOverflowAction('move')}
                accessibilityRole="button"
                style={({ pressed }) => [
                  styles.menuRow,
                  pressed && { backgroundColor: colors.bgHover },
                ]}
              >
                <FolderInput size={16} color={colors.textSecondary} strokeWidth={1.85} />
                <Text style={[typography.body, { color: colors.textPrimary }]}>
                  Move to folder…
                </Text>
              </Pressable>
            ) : null}

            {canEditViews && onOpenViewsPicker ? (
              <Pressable
                testID="email-bulk-overflow-views"
                onPress={() => {
                  setOverflowOpen(false);
                  onOpenViewsPicker();
                }}
                accessibilityRole="button"
                style={({ pressed }) => [
                  styles.menuRow,
                  pressed && { backgroundColor: colors.bgHover },
                ]}
              >
                <Layers size={16} color={colors.textSecondary} strokeWidth={1.85} />
                <Text style={[typography.body, { color: colors.textPrimary }]}>
                  Mail Views…
                </Text>
              </Pressable>
            ) : null}

            {currentMailViewSupportsOverrides &&
            currentMailViewName &&
            onRemoveFromCurrentView ? (
              <Pressable
                testID="email-bulk-overflow-remove-view"
                onPress={() => {
                  setOverflowOpen(false);
                  onRemoveFromCurrentView();
                }}
                accessibilityRole="button"
                style={({ pressed }) => [
                  styles.menuRow,
                  pressed && { backgroundColor: colors.bgHover },
                ]}
              >
                <Layers size={16} color={colors.statusWarn} strokeWidth={1.85} />
                <Text style={[typography.body, { color: colors.textPrimary }]}>
                  {`Remove from ${currentMailViewName}`}
                </Text>
              </Pressable>
            ) : null}

            {allowed.has('spam') && !primaryKinds.has('spam') ? (
              <Pressable
                testID="email-bulk-overflow-spam"
                onPress={() => triggerOverflowAction('spam')}
                accessibilityRole="button"
                style={({ pressed }) => [
                  styles.menuRow,
                  pressed && { backgroundColor: colors.bgHover },
                ]}
              >
                <ShieldAlert size={16} color={colors.statusErr} strokeWidth={1.85} />
                <Text style={[typography.body, { color: colors.statusErr }]}>
                  Report spam
                </Text>
              </Pressable>
            ) : null}

            {allowed.has('delete') && !primaryKinds.has('delete') ? (
              <Pressable
                testID="email-bulk-overflow-delete"
                disabled={isOffline}
                onPress={() => triggerOverflowAction('delete')}
                accessibilityRole="button"
                accessibilityState={{ disabled: isOffline }}
                style={({ pressed }) => [
                  styles.menuRow,
                  { opacity: isOffline ? 0.45 : 1 },
                  pressed && { backgroundColor: colors.bgHover },
                ]}
              >
                <Trash2 size={16} color={colors.statusErr} strokeWidth={1.85} />
                <Text style={[typography.body, { color: colors.statusErr }]}>
                  {isOffline ? 'Delete forever (online only)' : 'Delete forever'}
                </Text>
              </Pressable>
            ) : null}
          </View>
        </Pressable>
      </Modal>
    </View>
  );
}

const styles = StyleSheet.create({
  bar: {
    minHeight: 48,
    borderBottomWidth: 1,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
  },
  leftCluster: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    flex: 1,
    minWidth: 0,
  },
  countText: {
    fontVariant: ['tabular-nums'],
    flexShrink: 1,
  },
  selectAllBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingHorizontal: 8,
    paddingVertical: 4,
    minHeight: 32,
  },
  actionsCluster: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 2,
    flexShrink: 0,
  },
  iconButton: {
    width: 40,
    height: 40,
    alignItems: 'center',
    justifyContent: 'center',
  },
  modalBackdrop: {
    flex: 1,
    justifyContent: 'center',
    alignItems: 'center',
    padding: 24,
  },
  overflowSheet: {
    width: '100%',
    maxWidth: 320,
    borderWidth: 1,
    paddingVertical: 6,
    overflow: 'hidden',
  },
  menuRow: {
    minHeight: 44,
    paddingHorizontal: 16,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
  },
});
