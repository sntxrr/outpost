import { RotateCcw, Trash2, WifiOff } from 'lucide-react-native';
import React, { useCallback, useState } from 'react';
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
import { useTheme } from '@/theme';

import {
  OFFLINE_CONTACTS_EDIT_MESSAGE,
  type ContactsTrashSummaryResource,
} from './contacts-queries';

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

export interface ContactsTrashViewProps {
  readonly items: readonly ContactsTrashSummaryResource[];
  readonly retentionDays: number;
  readonly isLoading: boolean;
  readonly isOffline?: boolean;
  readonly busy?: boolean;
  readonly errorMessage?: string | null;
  readonly refreshControl?: React.ReactElement;
  readonly onRestore: (trashId: string) => void | Promise<void>;
  readonly onDeletePermanent: (trashId: string) => void | Promise<void>;
  readonly onEmptyTrash: () => void | Promise<void>;
}

/**
 * Workspace-wide Contacts Trash view (#1095):
 * - Displays 30-day retention notice and virtualized `FlatList` of trashed contacts
 * - Supports online-only Restore, Delete permanently (with confirmation), and Empty Trash
 * - Never renders Mail VIP toggle
 * - Honors tablet 3-Surface-style parity (Light & Dark) and offline `"Connect to edit contacts"`
 */
export function ContactsTrashView({
  items,
  retentionDays,
  isLoading,
  isOffline: isOfflineProp,
  busy = false,
  errorMessage,
  refreshControl,
  onRestore,
  onDeletePermanent,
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
  const [confirmEmptyOpen, setConfirmEmptyOpen] = useState(false);

  const actionsDisabled = isOffline || busy;
  const isCardSurface = surfaceMetrics.itemUsesCard;

  const handleConfirmDelete = useCallback(async () => {
    if (!pendingDeleteItem) {
      return;
    }
    const id = pendingDeleteItem.id;
    setPendingDeleteItem(null);
    await onDeletePermanent(id);
  }, [onDeletePermanent, pendingDeleteItem]);

  const handleConfirmEmpty = useCallback(async () => {
    setConfirmEmptyOpen(false);
    await onEmptyTrash();
  }, [onEmptyTrash]);

  const renderItem = useCallback(
    ({ item }: ListRenderItemInfo<ContactsTrashSummaryResource>) => {
      const deletedLabel = formatDeletedDate(item.deleted_at);
      const subtitleParts = [
        item.organization?.trim(),
        item.address_book_name,
        deletedLabel ? `Deleted ${deletedLabel}` : '',
      ].filter(Boolean);

      return (
        <View
          testID={`contacts-trash-row-${item.id}`}
          style={[
            styles.row,
            isCardSurface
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
                },
          ]}
        >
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
      colors.textPrimary,
      colors.textSecondary,
      isCardSurface,
      onRestore,
      radii.md,
      radii.sm,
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
            {`Trashed contacts are kept for ${retentionDays} days before permanent removal.`}
          </Text>
        </View>

        {items.length > 0 ? (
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

      {/* Inline confirmation for Delete permanently */}
      {pendingDeleteItem ? (
        <View
          testID="contacts-trash-confirm-delete"
          style={[
            styles.confirmCard,
            {
              margin: spacing.md,
              backgroundColor: colors.bgElevated,
              borderColor: colors.statusErr,
              borderRadius: radii.md,
              padding: spacing.md,
              gap: spacing.sm,
            },
          ]}
        >
          <Text style={[typography.bodyMedium, { color: colors.textPrimary }]}>
            {`Delete ${pendingDeleteItem.display_name || 'this contact'} permanently?`}
          </Text>
          <Text style={[typography.caption, { color: colors.textSecondary }]}>
            This contact will be permanently removed and cannot be recovered.
          </Text>
          <View style={styles.confirmActions}>
            <Pressable
              testID="contacts-trash-confirm-delete-cancel"
              onPress={() => setPendingDeleteItem(null)}
              accessibilityRole="button"
              accessibilityLabel="Cancel permanent delete"
              style={[
                styles.actionBtn,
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
              testID="contacts-trash-confirm-delete-ok"
              disabled={actionsDisabled}
              onPress={() => void handleConfirmDelete()}
              accessibilityRole="button"
              accessibilityLabel="Confirm delete permanently"
              style={[
                styles.actionBtn,
                {
                  borderRadius: radii.sm,
                  borderColor: colors.statusErr,
                  backgroundColor: colors.statusErr,
                },
              ]}
            >
              <Text style={[typography.caption, { color: colors.accentFg, fontWeight: '600' }]}>
                Delete permanently
              </Text>
            </Pressable>
          </View>
        </View>
      ) : null}

      {/* Inline confirmation for Empty Trash */}
      {confirmEmptyOpen ? (
        <View
          testID="contacts-trash-confirm-empty"
          style={[
            styles.confirmCard,
            {
              margin: spacing.md,
              backgroundColor: colors.bgElevated,
              borderColor: colors.statusErr,
              borderRadius: radii.md,
              padding: spacing.md,
              gap: spacing.sm,
            },
          ]}
        >
          <Text style={[typography.bodyMedium, { color: colors.textPrimary }]}>
            Empty Contacts Trash?
          </Text>
          <Text style={[typography.caption, { color: colors.textSecondary }]}>
            Every contact in Contacts Trash will be permanently deleted. This cannot be undone.
          </Text>
          <View style={styles.confirmActions}>
            <Pressable
              testID="contacts-trash-confirm-empty-cancel"
              onPress={() => setConfirmEmptyOpen(false)}
              accessibilityRole="button"
              accessibilityLabel="Cancel empty trash"
              style={[
                styles.actionBtn,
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
              testID="contacts-trash-confirm-empty-ok"
              disabled={actionsDisabled}
              onPress={() => void handleConfirmEmpty()}
              accessibilityRole="button"
              accessibilityLabel="Confirm empty trash"
              style={[
                styles.actionBtn,
                {
                  borderRadius: radii.sm,
                  borderColor: colors.statusErr,
                  backgroundColor: colors.statusErr,
                },
              ]}
            >
              <Text style={[typography.caption, { color: colors.accentFg, fontWeight: '600' }]}>
                Empty Trash
              </Text>
            </Pressable>
          </View>
        </View>
      ) : null}

      <FlatList
        testID="contacts-trash-list"
        data={items}
        keyExtractor={(item) => item.id}
        renderItem={renderItem}
        refreshControl={refreshControl}
        removeClippedSubviews={false}
        contentContainerStyle={items.length === 0 ? styles.emptyContainer : undefined}
        ListEmptyComponent={
          isLoading ? (
            <View style={styles.emptyState}>
              <ActivityIndicator color={colors.accent} />
              <Text style={[typography.secondary, { color: colors.textMuted }]}>
                Loading Trash…
              </Text>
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
  confirmCard: {
    borderWidth: 1,
  },
  confirmActions: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 8,
  },
  row: {
    gap: 10,
  },
  rowMain: {
    gap: 2,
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
