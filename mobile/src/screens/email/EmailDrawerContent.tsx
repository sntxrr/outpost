import {
  AlarmClock,
  AlertTriangle,
  Archive,
  Bell,
  Calendar,
  CalendarClock,
  ChevronDown,
  ChevronRight,
  Clock,
  Crown,
  Ellipsis,
  ExternalLink,
  FileText,
  Folder,
  FolderPlus,
  Inbox,
  Layers,
  Mail,
  Newspaper,
  Send,
  ShieldAlert,
  ShoppingBag,
  Star,
  Trash2,
  UploadCloud,
} from 'lucide-react-native';
import React, { useMemo, useState } from 'react';
import {
  Modal,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';

import { HairlineDivider, shadowTokenToStyle } from '@/surfaces';
import { useTheme } from '@/theme';

import { buildWebMailSettingsUrl } from '../settings/mail-settings-service';
import {
  allInboxesUnreadCount,
  buildMailFolderTree,
  folderDisplayLabel,
  followUpDrawerBadge,
  isProtectedFolder,
  mailViewDrawerBadge,
  orderMailViews,
  UNIFIED_VIEW_ITEMS,
  type DrawerBadge,
  type MailAccountResource,
  type MailBadgeMode,
  type MailFolderNode,
  type MailFolderResource,
  type MailSelection,
  type MailUnifiedViewId,
  type MailViewResource,
} from './mail-queries';

export interface EmailDrawerContentProps {
  readonly selection: MailSelection;
  readonly accounts: readonly MailAccountResource[];
  readonly folders: readonly MailFolderResource[];
  readonly views: readonly MailViewResource[];
  readonly hiddenViews: readonly string[];
  readonly grouping: boolean;
  readonly badgeMode: MailBadgeMode;
  readonly followUpsDueCount: number;
  readonly snoozedCount: number;
  readonly scheduledCount: number;
  readonly draftsCount: number;
  readonly serverOutboxCount: number;
  readonly waitingToSendCount: number;
  readonly waitingToSendExpiredCount?: number;
  readonly isOffline: boolean;
  readonly instanceUrl?: string | null;
  readonly onSelect: (selection: MailSelection) => void;
  readonly onCreateFolder?: (input: {
    readonly accountId: string;
    readonly name: string;
    readonly parentFolderId?: string;
  }) => Promise<void>;
  readonly onRenameFolder?: (folderId: string, name: string) => Promise<void>;
  readonly onDeleteFolder?: (folderId: string) => Promise<void>;
  readonly onEmptyFolder?: (folderId: string) => Promise<void>;
  readonly onOpenWebReconnect?: (url: string) => void;
}

type FolderInputDialogState =
  | { readonly kind: 'create'; readonly accountId: string; readonly parentFolderId?: string; readonly parentName?: string }
  | { readonly kind: 'rename'; readonly folder: MailFolderResource };

type FolderConfirmDialogState =
  | { readonly kind: 'delete'; readonly folder: MailFolderResource }
  | { readonly kind: 'empty'; readonly folder: MailFolderResource };

function unifiedIcon(id: MailUnifiedViewId | 'follow_ups' | 'scheduled') {
  switch (id) {
    case 'all_inboxes':
      return Inbox;
    case 'flagged':
      return Star;
    case 'snoozed':
      return Clock;
    case 'follow_ups':
      return AlarmClock;
    case 'scheduled':
      return CalendarClock;
    case 'drafts':
      return FileText;
    case 'sent':
      return Send;
    case 'all_mail':
      return Mail;
  }
}

function mailViewIcon(view: MailViewResource) {
  switch (view.id.toLowerCase()) {
    case 'vip':
      return Crown;
    case 'invites':
      return Calendar;
    case 'notifications':
      return Bell;
    case 'newsletters':
      return Newspaper;
    case 'purchases':
      return ShoppingBag;
    default:
      return Layers;
  }
}

function folderIcon(role?: string) {
  switch (role) {
    case 'inbox':
      return Inbox;
    case 'snoozed':
      return Clock;
    case 'drafts':
      return FileText;
    case 'sent':
      return Send;
    case 'archive':
      return Archive;
    case 'spam':
      return ShieldAlert;
    case 'trash':
      return Trash2;
    default:
      return Folder;
  }
}

function isSelectionActive(current: MailSelection, candidate: MailSelection): boolean {
  if (current.kind !== candidate.kind) {
    return false;
  }
  switch (current.kind) {
    case 'unified':
      return candidate.kind === 'unified' && current.id === candidate.id;
    case 'mail_view':
      return candidate.kind === 'mail_view' && current.id === candidate.id;
    case 'folder':
      return candidate.kind === 'folder' && current.id === candidate.id;
    default:
      return true;
  }
}

/**
 * Full Email App Drawer content rendered inside `#1085`'s shared `AppDrawer`:
 * - Unified views (`All Inboxes`, `Starred`, `Snoozed`, `Follow-ups` with due-only badge,
 *   `Scheduled`, `Drafts`, `Sent`, `All Mail`, conditional server `Outbox`)
 * - Distinct local `"Waiting to send"` (`Pending Changes`) entry/banner
 * - Collapsible `Views` section (built-in views in fixed order honoring hidden views +
 *   enabled Mail Rule-backed views in `position ASC`)
 * - Per-`Mail Account` folder trees with color swatches, non-blocking sync/re-auth
 *   reconnect banner, custom folder CRUD dialogs, and online-only Empty Trash/Spam.
 */
export function EmailDrawerContent({
  selection,
  accounts,
  folders,
  views,
  hiddenViews,
  grouping,
  badgeMode,
  followUpsDueCount,
  snoozedCount,
  scheduledCount,
  draftsCount,
  serverOutboxCount,
  waitingToSendCount,
  waitingToSendExpiredCount = 0,
  isOffline,
  instanceUrl,
  onSelect,
  onCreateFolder,
  onRenameFolder,
  onDeleteFolder,
  onEmptyFolder,
  onOpenWebReconnect,
}: EmailDrawerContentProps) {
  const { theme } = useTheme();
  const { colors, radii, shadows, spacing, typography } = theme;

  const [viewsExpanded, setViewsExpanded] = useState(true);
  const [expandedAccounts, setExpandedAccounts] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [collapsedFolders, setCollapsedFolders] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [menuFolder, setMenuFolder] = useState<MailFolderResource | null>(null);
  const [inputDialog, setInputDialog] = useState<FolderInputDialogState | null>(null);
  const [inputText, setInputText] = useState('');
  const [confirmDialog, setConfirmDialog] = useState<FolderConfirmDialogState | null>(null);
  const [dialogError, setDialogError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const unreadAllInboxes = useMemo(
    () => allInboxesUnreadCount(accounts, folders),
    [accounts, folders],
  );
  const orderedViews = useMemo(
    () => orderMailViews(views, hiddenViews),
    [views, hiddenViews],
  );
  const followUpBadge = useMemo(
    () => followUpDrawerBadge(followUpsDueCount, badgeMode),
    [followUpsDueCount, badgeMode],
  );
  const reconnectUrl = useMemo(
    () => buildWebMailSettingsUrl(instanceUrl),
    [instanceUrl],
  );

  const foldersByAccount = useMemo(() => {
    const map = new Map<string, MailFolderResource[]>();
    for (const folder of folders) {
      const list = map.get(folder.account_id);
      if (list) {
        list.push(folder);
      } else {
        map.set(folder.account_id, [folder]);
      }
    }
    return map;
  }, [folders]);

  const toggleFolderExpanded = (folderId: string) => {
    setCollapsedFolders((prev) => {
      const next = new Set(prev);
      if (next.has(folderId)) {
        next.delete(folderId);
      } else {
        next.add(folderId);
      }
      return next;
    });
  };

  const openCreateDialog = (accountId: string, parent?: MailFolderResource) => {
    setMenuFolder(null);
    setDialogError(null);
    setInputText('');
    setInputDialog({
      kind: 'create',
      accountId,
      parentFolderId: parent?.id,
      parentName: parent?.display_name,
    });
  };

  const openRenameDialog = (folder: MailFolderResource) => {
    setMenuFolder(null);
    setDialogError(null);
    setInputText(folder.display_name);
    setInputDialog({ kind: 'rename', folder });
  };

  const submitInputDialog = async () => {
    if (!inputDialog) {
      return;
    }
    const trimmed = inputText.trim();
    if (!trimmed) {
      setDialogError('Folder name cannot be empty.');
      return;
    }
    setBusy(true);
    setDialogError(null);
    try {
      if (inputDialog.kind === 'create') {
        await onCreateFolder?.({
          accountId: inputDialog.accountId,
          name: trimmed,
          parentFolderId: inputDialog.parentFolderId,
        });
      } else {
        await onRenameFolder?.(inputDialog.folder.id, trimmed);
      }
      setInputDialog(null);
      setInputText('');
    } catch (error) {
      setDialogError(error instanceof Error ? error.message : 'Folder update failed.');
    } finally {
      setBusy(false);
    }
  };

  const submitConfirmDialog = async () => {
    if (!confirmDialog) {
      return;
    }
    setBusy(true);
    setDialogError(null);
    try {
      if (confirmDialog.kind === 'delete') {
        await onDeleteFolder?.(confirmDialog.folder.id);
      } else {
        await onEmptyFolder?.(confirmDialog.folder.id);
      }
      setConfirmDialog(null);
    } catch (error) {
      setDialogError(error instanceof Error ? error.message : 'Action failed.');
    } finally {
      setBusy(false);
    }
  };

  const renderDrawerBadge = (badge: DrawerBadge, testIdPrefix: string) => {
    if (badge.kind === 'none') {
      return null;
    }
    if (badge.kind === 'dot') {
      return (
        <View
          testID={`${testIdPrefix}-dot`}
          accessibilityLabel={badge.ariaLabel}
          style={[styles.dotBadge, { backgroundColor: colors.accent }]}
        />
      );
    }
    return (
      <View
        style={[
          styles.countPill,
          { backgroundColor: colors.badgeBg, borderRadius: radii.xs },
        ]}
      >
        <Text
          testID={`${testIdPrefix}-count`}
          accessibilityLabel={badge.ariaLabel}
          style={[typography.micro, styles.tabular, { color: colors.badgeText }]}
        >
          {badge.text}
        </Text>
      </View>
    );
  };

  const renderFolderNode = (node: MailFolderNode, depth: number): React.ReactNode => {
    const { folder, children } = node;
    const Icon = folderIcon(folder.role);
    const active = isSelectionActive(selection, { kind: 'folder', id: folder.id });
    const isCollapsed = collapsedFolders.has(folder.id);
    const hasChildren = children.length > 0;
    const badgeCount =
      folder.role === 'drafts' || folder.role === 'trash' || folder.role === 'spam'
        ? folder.total_count
        : folder.unread_count;
    const showMenu =
      !isProtectedFolder(folder) ||
      folder.role === 'trash' ||
      folder.role === 'spam' ||
      folder.selectable;

    return (
      <View key={folder.id}>
        <View
          style={[
            styles.navRowWrap,
            {
              paddingLeft: spacing.sm + depth * 14,
              backgroundColor: active ? colors.selectionBg : 'transparent',
            },
          ]}
        >
          {hasChildren ? (
            <Pressable
              testID={`email-drawer-folder-expand-${folder.id}`}
              onPress={() => toggleFolderExpanded(folder.id)}
              hitSlop={6}
              accessibilityRole="button"
              accessibilityLabel={
                isCollapsed
                  ? `Expand ${folderDisplayLabel(folder)}`
                  : `Collapse ${folderDisplayLabel(folder)}`
              }
              style={styles.treeChevron}
            >
              {isCollapsed ? (
                <ChevronRight size={13} color={colors.textMuted} strokeWidth={2} />
              ) : (
                <ChevronDown size={13} color={colors.textMuted} strokeWidth={2} />
              )}
            </Pressable>
          ) : (
            <View style={styles.treeChevronSpacer} />
          )}

          <Pressable
            testID={`email-drawer-folder-${folder.id}`}
            disabled={!folder.selectable}
            onPress={() => onSelect({ kind: 'folder', id: folder.id })}
            accessibilityRole="button"
            accessibilityLabel={folderDisplayLabel(folder)}
            accessibilityState={{ selected: active, disabled: !folder.selectable }}
            style={({ pressed }) => [
              styles.folderRowButton,
              pressed && !active && { backgroundColor: colors.bgHover },
            ]}
          >
            <Icon
              size={15}
              color={active ? colors.accentText : colors.textSecondary}
              strokeWidth={1.8}
            />
            <Text
              numberOfLines={1}
              style={[
                active ? typography.bodyMedium : typography.secondary,
                styles.navLabel,
                { color: active ? colors.accentText : colors.textPrimary },
              ]}
            >
              {folderDisplayLabel(folder)}
            </Text>
            {badgeCount > 0 && badgeMode !== 'off'
              ? badgeMode === 'dot'
                ? renderDrawerBadge(
                    {
                      kind: 'dot',
                      ariaLabel: `${folderDisplayLabel(folder)} has unread mail`,
                    },
                    `email-drawer-folder-${folder.id}`,
                  )
                : (
                    <Text
                      testID={`email-drawer-folder-count-${folder.id}`}
                      style={[
                        typography.micro,
                        styles.tabular,
                        { color: active ? colors.accentText : colors.textMuted },
                      ]}
                    >
                      {String(badgeCount)}
                    </Text>
                  )
              : null}
          </Pressable>

          {showMenu ? (
            <Pressable
              testID={`email-drawer-folder-menu-${folder.id}`}
              onPress={() => {
                setDialogError(null);
                setMenuFolder(folder);
              }}
              hitSlop={6}
              accessibilityRole="button"
              accessibilityLabel={`Folder options for ${folderDisplayLabel(folder)}`}
              style={({ pressed }) => [
                styles.folderMoreBtn,
                { borderRadius: radii.xs },
                pressed && { backgroundColor: colors.bgHover },
              ]}
            >
              <Ellipsis size={14} color={colors.textMuted} strokeWidth={1.9} />
            </Pressable>
          ) : null}
        </View>

        {hasChildren && !isCollapsed
          ? children.map((child) => renderFolderNode(child, depth + 1))
          : null}
      </View>
    );
  };

  return (
    <ScrollView
      testID="email-drawer-content"
      showsVerticalScrollIndicator={false}
      contentContainerStyle={styles.scrollContent}
    >
      {/* Local "Waiting to send" (Pending Changes) — visually distinct from server Outbox */}
      {waitingToSendCount > 0 ? (
        <View style={[styles.sectionBlock, { paddingHorizontal: spacing.sm }]}>
          <Pressable
            testID="email-drawer-waiting-to-send"
            onPress={() => onSelect({ kind: 'waiting_to_send' })}
            accessibilityRole="button"
            accessibilityLabel={`Waiting to send on this device, ${waitingToSendCount} queued`}
            accessibilityState={{
              selected: isSelectionActive(selection, { kind: 'waiting_to_send' }),
            }}
            style={({ pressed }) => [
              styles.waitingToSendCard,
              {
                backgroundColor: isSelectionActive(selection, { kind: 'waiting_to_send' })
                  ? colors.selectionBg
                  : pressed
                    ? colors.bgHover
                    : colors.bgElevated,
                borderColor:
                  waitingToSendExpiredCount > 0
                    ? colors.statusWarn
                    : colors.borderHairline,
                borderRadius: radii.sm,
              },
            ]}
          >
            <UploadCloud
              size={16}
              color={
                waitingToSendExpiredCount > 0 ? colors.statusWarn : colors.accentText
              }
              strokeWidth={1.9}
            />
            <View style={styles.waitingToSendCopy}>
              <Text
                numberOfLines={1}
                style={[typography.secondary, styles.waitingToSendTitle, { color: colors.textPrimary }]}
              >
                Waiting to send
              </Text>
              <Text
                numberOfLines={1}
                style={[typography.micro, { color: colors.textSecondary }]}
              >
                {waitingToSendExpiredCount > 0
                  ? `${waitingToSendExpiredCount} need confirmation (>24h)`
                  : 'Queued on this device'}
              </Text>
            </View>
            <View
              style={[
                styles.countPill,
                {
                  backgroundColor:
                    waitingToSendExpiredCount > 0 ? colors.statusWarn : colors.badgeBg,
                  borderRadius: radii.xs,
                },
              ]}
            >
              <Text
                testID="email-drawer-waiting-to-send-count"
                style={[
                  typography.micro,
                  styles.tabular,
                  {
                    color:
                      waitingToSendExpiredCount > 0
                        ? colors.accentFg
                        : colors.badgeText,
                  },
                ]}
              >
                {String(waitingToSendCount)}
              </Text>
            </View>
          </Pressable>
        </View>
      ) : null}

      {/* Unified views */}
      <View style={styles.sectionBlock}>
        <Text
          style={[
            typography.micro,
            styles.sectionHeading,
            { color: colors.textMuted, paddingHorizontal: spacing.md },
          ]}
        >
          UNIFIED
        </Text>
        {UNIFIED_VIEW_ITEMS.map(({ id, label }) => {
          const Icon = unifiedIcon(id);
          const nextSelection: MailSelection =
            id === 'follow_ups'
              ? { kind: 'follow_ups' }
              : id === 'scheduled'
                ? { kind: 'scheduled' }
                : { kind: 'unified', id };
          const active = isSelectionActive(selection, nextSelection);
          const numericCount =
            id === 'all_inboxes'
              ? unreadAllInboxes
              : id === 'snoozed'
                ? snoozedCount
                : id === 'scheduled'
                  ? scheduledCount
                  : id === 'drafts'
                    ? draftsCount
                    : 0;

          return (
            <Pressable
              key={id}
              testID={`email-drawer-unified-${id}`}
              onPress={() => onSelect(nextSelection)}
              accessibilityRole="button"
              accessibilityLabel={label}
              accessibilityState={{ selected: active }}
              style={({ pressed }) => [
                styles.navRow,
                {
                  paddingHorizontal: spacing.md,
                  backgroundColor: active
                    ? colors.selectionBg
                    : pressed
                      ? colors.bgHover
                      : 'transparent',
                },
              ]}
            >
              <Icon
                size={16}
                color={active ? colors.accentText : colors.textSecondary}
                strokeWidth={1.8}
              />
              <Text
                numberOfLines={1}
                style={[
                  active ? typography.bodyMedium : typography.secondary,
                  styles.navLabel,
                  { color: active ? colors.accentText : colors.textPrimary },
                ]}
              >
                {label}
              </Text>
              {id === 'follow_ups'
                ? renderDrawerBadge(followUpBadge, 'email-drawer-followups-badge')
                : numericCount > 0 ? (
                    <Text
                      testID={`email-drawer-unified-count-${id}`}
                      style={[
                        typography.micro,
                        styles.tabular,
                        { color: active ? colors.accentText : colors.textMuted },
                      ]}
                    >
                      {String(numericCount)}
                    </Text>
                  ) : null}
            </Pressable>
          );
        })}

        {/* Conditional Server Outbox (shown ONLY when server Outbox is non-empty) */}
        {serverOutboxCount > 0 ? (
          <Pressable
            testID="email-drawer-server-outbox"
            onPress={() => onSelect({ kind: 'outbox' })}
            accessibilityRole="button"
            accessibilityLabel={`Outbox (server), ${serverOutboxCount}`}
            accessibilityState={{
              selected: isSelectionActive(selection, { kind: 'outbox' }),
            }}
            style={({ pressed }) => [
              styles.navRow,
              {
                paddingHorizontal: spacing.md,
                backgroundColor: isSelectionActive(selection, { kind: 'outbox' })
                  ? colors.selectionBg
                  : pressed
                    ? colors.bgHover
                    : 'transparent',
              },
            ]}
          >
            <Send
              size={16}
              color={
                isSelectionActive(selection, { kind: 'outbox' })
                  ? colors.accentText
                  : colors.statusWarn
              }
              strokeWidth={1.8}
            />
            <Text
              numberOfLines={1}
              style={[
                isSelectionActive(selection, { kind: 'outbox' })
                  ? typography.bodyMedium
                  : typography.secondary,
                styles.navLabel,
                {
                  color: isSelectionActive(selection, { kind: 'outbox' })
                    ? colors.accentText
                    : colors.textPrimary,
                },
              ]}
            >
              Outbox
            </Text>
            <Text
              testID="email-drawer-server-outbox-count"
              style={[typography.micro, styles.tabular, { color: colors.statusWarn }]}
            >
              {String(serverOutboxCount)}
            </Text>
          </Pressable>
        ) : null}
      </View>

      <HairlineDivider />

      {/* Collapsible Views section */}
      <View style={styles.sectionBlock} testID="email-drawer-views-section">
        <Pressable
          testID="email-drawer-views-toggle"
          onPress={() => setViewsExpanded((prev) => !prev)}
          accessibilityRole="button"
          accessibilityLabel="Views"
          accessibilityState={{ expanded: viewsExpanded }}
          style={[styles.collapsibleHeader, { paddingHorizontal: spacing.md }]}
        >
          {viewsExpanded ? (
            <ChevronDown size={13} color={colors.textMuted} strokeWidth={2} />
          ) : (
            <ChevronRight size={13} color={colors.textMuted} strokeWidth={2} />
          )}
          <Text style={[typography.micro, styles.sectionHeadingInline, { color: colors.textMuted }]}>
            VIEWS
          </Text>
        </Pressable>

        {viewsExpanded ? (
          orderedViews.length === 0 ? (
            <Text
              testID="email-drawer-views-empty"
              style={[
                typography.caption,
                { color: colors.textMuted, paddingHorizontal: spacing.md, paddingVertical: 4 },
              ]}
            >
              All views hidden
            </Text>
          ) : (
            orderedViews.map((view) => {
              const Icon = mailViewIcon(view);
              const active = isSelectionActive(selection, {
                kind: 'mail_view',
                id: view.id,
              });
              const badge = mailViewDrawerBadge(view, grouping, badgeMode);
              return (
                <Pressable
                  key={view.id}
                  testID={`email-drawer-view-${view.id}`}
                  onPress={() => onSelect({ kind: 'mail_view', id: view.id })}
                  accessibilityRole="button"
                  accessibilityLabel={view.name}
                  accessibilityState={{ selected: active }}
                  style={({ pressed }) => [
                    styles.navRow,
                    {
                      paddingHorizontal: spacing.md,
                      backgroundColor: active
                        ? colors.selectionBg
                        : pressed
                          ? colors.bgHover
                          : 'transparent',
                    },
                  ]}
                >
                  <Icon
                    size={15}
                    color={active ? colors.accentText : colors.textSecondary}
                    strokeWidth={1.8}
                  />
                  <Text
                    numberOfLines={1}
                    style={[
                      active ? typography.bodyMedium : typography.secondary,
                      styles.navLabel,
                      { color: active ? colors.accentText : colors.textPrimary },
                    ]}
                  >
                    {view.name}
                  </Text>
                  {renderDrawerBadge(badge, `email-drawer-view-badge-${view.id}`)}
                </Pressable>
              );
            })
          )
        ) : null}
      </View>

      <HairlineDivider />

      {/* Per-Mail Account folder trees (collapsed by default) */}
      {accounts.map((account) => {
        const accountFolders = foldersByAccount.get(account.id) ?? [];
        const tree = buildMailFolderTree(accountFolders);
        const hasSyncError =
          account.state === 'error' || account.state === 'reauthorization_required';
        const isActiveFolderInAccount =
          selection.kind === 'folder' &&
          accountFolders.some((f) => f.id === selection.id);
        const accountExpanded = expandedAccounts.has(account.id) || isActiveFolderInAccount;

        return (
          <View
            key={account.id}
            testID={`email-drawer-account-${account.id}`}
            style={styles.sectionBlock}
          >
            <View style={[styles.accountHeader, { paddingHorizontal: spacing.md }]}>
              <Pressable
                testID={`email-drawer-account-toggle-${account.id}`}
                onPress={() =>
                  setExpandedAccounts((prev) => {
                    const next = new Set(prev);
                    if (next.has(account.id)) {
                      next.delete(account.id);
                    } else {
                      next.add(account.id);
                    }
                    return next;
                  })
                }
                accessibilityRole="button"
                accessibilityLabel={account.name || account.email}
                accessibilityState={{ expanded: accountExpanded }}
                style={styles.accountToggleBtn}
              >
                {accountExpanded ? (
                  <ChevronDown size={13} color={colors.textMuted} strokeWidth={2} />
                ) : (
                  <ChevronRight size={13} color={colors.textMuted} strokeWidth={2} />
                )}
                <View
                  testID={`email-drawer-account-swatch-${account.id}`}
                  style={[
                    styles.accountSwatch,
                    { backgroundColor: account.color || colors.accent },
                  ]}
                />
                <View style={styles.accountTitleWrap}>
                  <Text
                    numberOfLines={1}
                    style={[typography.caption, styles.accountName, { color: colors.textPrimary }]}
                  >
                    {account.name || account.email}
                  </Text>
                  {account.name && account.name !== account.email ? (
                    <Text
                      numberOfLines={1}
                      style={[typography.micro, { color: colors.textMuted }]}
                    >
                      {account.email}
                    </Text>
                  ) : null}
                </View>
              </Pressable>
              <Pressable
                testID={`email-drawer-new-folder-${account.id}`}
                onPress={() => openCreateDialog(account.id)}
                hitSlop={6}
                accessibilityRole="button"
                accessibilityLabel={`New folder in ${account.name || account.email}`}
                style={({ pressed }) => [
                  styles.folderMoreBtn,
                  { borderRadius: radii.xs },
                  pressed && { backgroundColor: colors.bgHover },
                ]}
              >
                <FolderPlus size={14} color={colors.textSecondary} strokeWidth={1.85} />
              </Pressable>
            </View>

            {/* Non-blocking sync / re-auth warning banner linking to web reconnect */}
            {hasSyncError ? (
              <Pressable
                testID={`email-drawer-reconnect-${account.id}`}
                disabled={!reconnectUrl || !onOpenWebReconnect}
                onPress={() => {
                  if (reconnectUrl && onOpenWebReconnect) {
                    onOpenWebReconnect(reconnectUrl);
                  }
                }}
                accessibilityRole="button"
                accessibilityLabel={`Reconnect ${account.email} on the web`}
                style={[
                  styles.reconnectBanner,
                  {
                    marginHorizontal: spacing.sm,
                    backgroundColor: colors.bgElevated,
                    borderColor: colors.statusErr,
                    borderRadius: radii.xs,
                  },
                ]}
              >
                <AlertTriangle size={14} color={colors.statusErr} strokeWidth={2} />
                <View style={styles.reconnectCopy}>
                  <Text
                    numberOfLines={2}
                    style={[typography.micro, { color: colors.textPrimary, fontWeight: '600' }]}
                  >
                    {account.state === 'reauthorization_required'
                      ? 'Re-authentication required'
                      : 'Sync error'}
                  </Text>
                  <Text
                    numberOfLines={1}
                    style={[typography.micro, { color: colors.accentText }]}
                  >
                    Reconnect on the web
                  </Text>
                </View>
                <ExternalLink size={12} color={colors.accentText} strokeWidth={2} />
              </Pressable>
            ) : null}

            {accountExpanded ? tree.map((node) => renderFolderNode(node, 0)) : null}
          </View>
        );
      })}

      {/* Folder action sheet */}
      <Modal
        visible={menuFolder !== null}
        transparent
        animationType="fade"
        onRequestClose={() => setMenuFolder(null)}
      >
        <Pressable
          testID="email-folder-menu-backdrop"
          onPress={() => setMenuFolder(null)}
          style={[styles.modalBackdrop, { backgroundColor: colors.overlayScrim }]}
        >
          {menuFolder ? (
            <View
              testID="email-folder-menu-sheet"
              style={[
                styles.dialogCard,
                {
                  backgroundColor: colors.bgElevated,
                  borderColor: colors.borderHairline,
                  borderRadius: radii.md,
                },
                shadowTokenToStyle(shadows.shadowOverlay),
              ]}
            >
              <Text
                numberOfLines={1}
                style={[
                  typography.bodyMedium,
                  styles.dialogTitle,
                  { color: colors.textPrimary },
                ]}
              >
                {folderDisplayLabel(menuFolder)}
              </Text>

              <Pressable
                testID="email-folder-action-new-inside"
                onPress={() => openCreateDialog(menuFolder.account_id, menuFolder)}
                accessibilityRole="button"
                style={({ pressed }) => [
                  styles.dialogRow,
                  pressed && { backgroundColor: colors.bgHover },
                ]}
              >
                <FolderPlus size={16} color={colors.textSecondary} strokeWidth={1.8} />
                <Text style={[typography.body, { color: colors.textPrimary }]}>
                  New folder inside…
                </Text>
              </Pressable>

              {!isProtectedFolder(menuFolder) ? (
                <>
                  <Pressable
                    testID="email-folder-action-rename"
                    onPress={() => openRenameDialog(menuFolder)}
                    accessibilityRole="button"
                    style={({ pressed }) => [
                      styles.dialogRow,
                      pressed && { backgroundColor: colors.bgHover },
                    ]}
                  >
                    <Folder size={16} color={colors.textSecondary} strokeWidth={1.8} />
                    <Text style={[typography.body, { color: colors.textPrimary }]}>
                      Rename folder…
                    </Text>
                  </Pressable>
                  <Pressable
                    testID="email-folder-action-delete"
                    onPress={() => {
                      const target = menuFolder;
                      setMenuFolder(null);
                      setDialogError(null);
                      setConfirmDialog({ kind: 'delete', folder: target });
                    }}
                    accessibilityRole="button"
                    style={({ pressed }) => [
                      styles.dialogRow,
                      pressed && { backgroundColor: colors.bgHover },
                    ]}
                  >
                    <Trash2 size={16} color={colors.statusErr} strokeWidth={1.8} />
                    <Text style={[typography.body, { color: colors.statusErr }]}>
                      Delete folder
                    </Text>
                  </Pressable>
                </>
              ) : null}

              {menuFolder.role === 'trash' || menuFolder.role === 'spam' ? (
                <Pressable
                  testID="email-folder-action-empty"
                  disabled={isOffline || menuFolder.total_count === 0}
                  onPress={() => {
                    const target = menuFolder;
                    setMenuFolder(null);
                    setDialogError(null);
                    setConfirmDialog({ kind: 'empty', folder: target });
                  }}
                  accessibilityRole="button"
                  accessibilityState={{
                    disabled: isOffline || menuFolder.total_count === 0,
                  }}
                  style={({ pressed }) => [
                    styles.dialogRow,
                    { opacity: isOffline || menuFolder.total_count === 0 ? 0.45 : 1 },
                    pressed && { backgroundColor: colors.bgHover },
                  ]}
                >
                  <Trash2 size={16} color={colors.statusErr} strokeWidth={1.8} />
                  <Text style={[typography.body, { color: colors.statusErr }]}>
                    {menuFolder.role === 'spam'
                      ? isOffline
                        ? 'Empty Spam (online only)'
                        : 'Empty Spam'
                      : isOffline
                        ? 'Empty Trash (online only)'
                        : 'Empty Trash'}
                  </Text>
                </Pressable>
              ) : null}
            </View>
          ) : null}
        </Pressable>
      </Modal>

      {/* Create / Rename custom folder dialog */}
      <Modal
        visible={inputDialog !== null}
        transparent
        animationType="fade"
        onRequestClose={() => setInputDialog(null)}
      >
        <View style={[styles.modalBackdrop, { backgroundColor: colors.overlayScrim }]}>
          <View
            testID="email-folder-input-dialog"
            style={[
              styles.dialogCard,
              {
                backgroundColor: colors.bgElevated,
                borderColor: colors.borderHairline,
                borderRadius: radii.md,
                padding: spacing.lg,
              },
              shadowTokenToStyle(shadows.shadowOverlay),
            ]}
          >
            <Text style={[typography.heading, { color: colors.textPrimary }]}>
              {inputDialog?.kind === 'rename'
                ? 'Rename folder'
                : inputDialog?.parentName
                  ? `New folder in ${inputDialog.parentName}`
                  : 'New folder'}
            </Text>

            <TextInput
              testID="email-folder-dialog-input"
              value={inputText}
              onChangeText={setInputText}
              placeholder="Folder name"
              placeholderTextColor={colors.textMuted}
              autoFocus
              style={[
                typography.body,
                styles.dialogInput,
                {
                  color: colors.textPrimary,
                  backgroundColor: colors.bgCanvas,
                  borderColor: colors.borderStrong,
                  borderRadius: radii.sm,
                },
              ]}
            />

            {dialogError ? (
              <Text style={[typography.caption, { color: colors.statusErr }]}>
                {dialogError}
              </Text>
            ) : null}

            <View style={styles.dialogActions}>
              <Pressable
                testID="email-folder-dialog-cancel"
                disabled={busy}
                onPress={() => setInputDialog(null)}
                accessibilityRole="button"
                style={[styles.dialogBtn, { borderRadius: radii.sm }]}
              >
                <Text style={[typography.bodyMedium, { color: colors.textSecondary }]}>
                  Cancel
                </Text>
              </Pressable>
              <Pressable
                testID="email-folder-dialog-confirm"
                disabled={busy}
                onPress={() => void submitInputDialog()}
                accessibilityRole="button"
                style={[
                  styles.dialogBtn,
                  { backgroundColor: colors.accent, borderRadius: radii.sm },
                ]}
              >
                <Text style={[typography.bodyMedium, { color: colors.accentFg }]}>
                  {inputDialog?.kind === 'rename' ? 'Rename' : 'Create'}
                </Text>
              </Pressable>
            </View>
          </View>
        </View>
      </Modal>

      {/* Delete folder / Empty Trash / Empty Spam confirmation dialog */}
      <Modal
        visible={confirmDialog !== null}
        transparent
        animationType="fade"
        onRequestClose={() => setConfirmDialog(null)}
      >
        <View style={[styles.modalBackdrop, { backgroundColor: colors.overlayScrim }]}>
          <View
            testID="email-folder-confirm-dialog"
            style={[
              styles.dialogCard,
              {
                backgroundColor: colors.bgElevated,
                borderColor: colors.borderHairline,
                borderRadius: radii.md,
                padding: spacing.lg,
              },
              shadowTokenToStyle(shadows.shadowOverlay),
            ]}
          >
            <Text style={[typography.heading, { color: colors.textPrimary }]}>
              {confirmDialog?.kind === 'delete'
                ? `Delete "${confirmDialog.folder.display_name}"?`
                : confirmDialog?.folder.role === 'spam'
                  ? 'Empty Spam?'
                  : 'Empty Trash?'}
            </Text>
            <Text style={[typography.secondary, { color: colors.textSecondary }]}>
              {confirmDialog?.kind === 'delete'
                ? 'This permanently removes the custom folder from the server.'
                : 'All messages in this folder will be permanently deleted. This cannot be undone.'}
            </Text>

            {dialogError ? (
              <Text style={[typography.caption, { color: colors.statusErr }]}>
                {dialogError}
              </Text>
            ) : null}

            <View style={styles.dialogActions}>
              <Pressable
                testID="email-folder-confirm-cancel"
                disabled={busy}
                onPress={() => setConfirmDialog(null)}
                accessibilityRole="button"
                style={[styles.dialogBtn, { borderRadius: radii.sm }]}
              >
                <Text style={[typography.bodyMedium, { color: colors.textSecondary }]}>
                  Cancel
                </Text>
              </Pressable>
              <Pressable
                testID="email-folder-confirm-submit"
                disabled={busy}
                onPress={() => void submitConfirmDialog()}
                accessibilityRole="button"
                style={[
                  styles.dialogBtn,
                  { backgroundColor: colors.statusErr, borderRadius: radii.sm },
                ]}
              >
                <Text style={[typography.bodyMedium, { color: colors.accentFg }]}>
                  {confirmDialog?.kind === 'delete' ? 'Delete' : 'Empty permanently'}
                </Text>
              </Pressable>
            </View>
          </View>
        </View>
      </Modal>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  scrollContent: {
    paddingVertical: 8,
    paddingBottom: 24,
  },
  sectionBlock: {
    paddingVertical: 6,
  },
  sectionHeading: {
    fontWeight: '600',
    letterSpacing: 0.6,
    marginBottom: 4,
  },
  sectionHeadingInline: {
    fontWeight: '600',
    letterSpacing: 0.6,
  },
  collapsibleHeader: {
    minHeight: 34,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  navRow: {
    minHeight: 40,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
  },
  navRowWrap: {
    minHeight: 38,
    flexDirection: 'row',
    alignItems: 'center',
    paddingRight: 6,
  },
  folderRowButton: {
    flex: 1,
    minHeight: 38,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingRight: 4,
  },
  treeChevron: {
    width: 22,
    height: 30,
    alignItems: 'center',
    justifyContent: 'center',
  },
  treeChevronSpacer: {
    width: 22,
  },
  folderMoreBtn: {
    width: 28,
    height: 28,
    alignItems: 'center',
    justifyContent: 'center',
  },
  navLabel: {
    flex: 1,
    minWidth: 0,
  },
  tabular: {
    fontVariant: ['tabular-nums'],
  },
  countPill: {
    paddingHorizontal: 6,
    paddingVertical: 1,
  },
  dotBadge: {
    width: 7,
    height: 7,
    borderRadius: 999,
  },
  waitingToSendCard: {
    borderWidth: 1,
    paddingHorizontal: 10,
    paddingVertical: 8,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  waitingToSendCopy: {
    flex: 1,
    minWidth: 0,
  },
  waitingToSendTitle: {
    fontWeight: '600',
  },
  accountHeader: {
    minHeight: 40,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    marginBottom: 2,
  },
  accountToggleBtn: {
    flex: 1,
    minHeight: 40,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    minWidth: 0,
  },
  accountSwatch: {
    width: 10,
    height: 10,
    borderRadius: 3,
    flexShrink: 0,
  },
  accountTitleWrap: {
    flex: 1,
    minWidth: 0,
  },
  accountName: {
    fontWeight: '600',
  },
  reconnectBanner: {
    borderWidth: 1,
    paddingHorizontal: 10,
    paddingVertical: 7,
    marginBottom: 6,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  reconnectCopy: {
    flex: 1,
    minWidth: 0,
    gap: 1,
  },
  modalBackdrop: {
    flex: 1,
    justifyContent: 'center',
    alignItems: 'center',
    padding: 24,
  },
  dialogCard: {
    width: '100%',
    maxWidth: 320,
    borderWidth: 1,
    gap: 10,
    overflow: 'hidden',
  },
  dialogTitle: {
    paddingHorizontal: 16,
    paddingTop: 14,
    paddingBottom: 4,
  },
  dialogRow: {
    minHeight: 44,
    paddingHorizontal: 16,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
  },
  dialogInput: {
    borderWidth: 1,
    paddingHorizontal: 12,
    paddingVertical: 9,
    minHeight: 42,
  },
  dialogActions: {
    flexDirection: 'row',
    justifyContent: 'flex-end',
    gap: 8,
    marginTop: 4,
  },
  dialogBtn: {
    minHeight: 38,
    paddingHorizontal: 14,
    alignItems: 'center',
    justifyContent: 'center',
  },
});
