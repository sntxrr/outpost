import {
  AlarmClock,
  AlertTriangle,
  CalendarClock,
  Check,
  ChevronDown,
  ChevronRight,
  Clock,
  ExternalLink,
  FileEdit,
  Folder,
  Inbox,
  Layers,
  Pin,
  Send,
  Trash2,
  UploadCloud,
} from 'lucide-react-native';
import React, { useCallback, useMemo, useState } from 'react';
import {
  ActivityIndicator,
  FlatList,
  Pressable,
  SectionList,
  StyleSheet,
  Text,
  View,
  type ListRenderItemInfo,
  type RefreshControlProps,
  type SectionListData,
  type SectionListRenderItemInfo,
} from 'react-native';

import {
  ActionSheet,
  HairlineDivider,
  SwipeableRow,
  SwipeDismissSheet,
  SwipeDismissSheetScrollView,
  type ActionSheetAction,
  type SwipeableRowAction,
} from '@/surfaces';
import { useTheme } from '@/theme';

import {
  buildWebMailSettingsUrl,
  type MailSwipeAction,
} from '../settings/mail-settings-service';
import { EmailBulkBar } from './EmailBulkBar';
import { EmailRow } from './EmailRow';
import type { MailRowDensity } from './mail-preferences';
import {
  buildOwnMailAddressSet,
  buildSnoozePresets,
  canOverrideMailView,
  folderDisplayLabel,
  formatEmailTimestamp,
  groupEmailListItems,
  isMultiAccountSelection,
  isPinnedFirstSelection,
  normalizeSenderEmail,
  resolveEmailRowCorrespondent,
  resolveFolderRole,
  resolveRowAvatar,
  serializeMailSelection,
  shouldGroupByDate,
  type EmailListItem,
  type EmailListSection,
  type MailAccountResource,
  type MailDraftsViewItem,
  type MailFolderResource,
  type MailFollowUpResource,
  type MailListSort,
  type MailOutboxResource,
  type MailSelection,
  type MailTriageActionKind,
  type MailViewResource,
  type MailWeekStart,
  type ResolvedSwipeAction,
  type SenderPhotoRecord,
  type WaitingToSendItemSummary,
} from './mail-queries';

export interface EmailListPaneProps {
  readonly selection: MailSelection;
  readonly items: readonly EmailListItem[];
  readonly accounts: readonly MailAccountResource[];
  readonly folders: readonly MailFolderResource[];
  readonly views: readonly MailViewResource[];
  readonly draftsViewItems?: readonly MailDraftsViewItem[];
  readonly scheduledItems?: readonly MailOutboxResource[];
  readonly serverOutboxItems?: readonly MailOutboxResource[];
  readonly followUpsDue?: readonly MailFollowUpResource[];
  readonly followUpsWaiting?: readonly MailFollowUpResource[];
  readonly waitingToSendItems?: readonly WaitingToSendItemSummary[];
  readonly senderPhotos?: SenderPhotoRecord;
  readonly ownAddresses?: ReadonlySet<string>;
  readonly remoteImageAllowlist?: ReadonlySet<string>;
  readonly instanceUrl?: string | null;
  readonly getAccessToken?: () => Promise<string | null>;
  readonly fetchImpl?: typeof fetch;
  readonly selectedItemId: string | null;
  readonly selectedIds: ReadonlySet<string>;
  readonly sort?: MailListSort;
  readonly rowDensity: MailRowDensity;
  readonly showAvatars: boolean;
  readonly swipeLeftConfig: MailSwipeAction;
  readonly swipeRightConfig: MailSwipeAction;
  readonly isOffline: boolean;
  readonly isLoading: boolean;
  readonly hasMore: boolean;
  /** Per-row reset counters passed to `SwipeableRow.resetKey` on Undo/failure. */
  readonly rowResetVersions?: Readonly<Record<string, number>>;
  /** Normalized Mail VIP sender email set for single-select bulk bar parity. */
  readonly vipEmails?: ReadonlySet<string>;
  readonly refreshControl?: React.ReactElement;
  readonly now?: Date;
  readonly weekStart?: MailWeekStart;
  readonly timeZone?: string;
  readonly onLoadMore?: () => void;
  readonly onSelectItem: (item: EmailListItem) => void;
  readonly onToggleCheck: (item: EmailListItem) => void;
  readonly onLongPressItem: (item: EmailListItem) => void;
  readonly onClearSelection: () => void;
  readonly onSelectAll: () => void;
  readonly onOpenDraft?: (draftId: string, accountId: string) => void;
  readonly onDiscardDraftItem?: (
    item: MailDraftsViewItem,
  ) => void | boolean | Promise<void | boolean>;
  readonly onOpenFollowUp?: (item: MailFollowUpResource) => void;
  readonly onOpenScheduled?: (item: MailOutboxResource) => void;
  readonly onOpenOutbox?: (item: MailOutboxResource) => void;
  readonly onExecuteSwipeAction: (
    item: EmailListItem,
    action: ResolvedSwipeAction,
  ) => void | boolean | Promise<void | boolean>;
  readonly onBulkAction: (actionKind: MailTriageActionKind, extra?: {
    readonly destinationFolderId?: string;
    readonly wakeAt?: string;
    readonly targetItem?: EmailListItem;
  }) => void;
  readonly onSingleReply?: (item: EmailListItem) => void;
  readonly onSingleReplyAll?: (item: EmailListItem) => void;
  readonly onSingleForward?: (item: EmailListItem) => void;
  readonly onSingleAddToTasks?: (item: EmailListItem) => void;
  readonly onSingleAddToCalendar?: (item: EmailListItem) => void;
  readonly onSingleToggleVip?: (item: EmailListItem) => void;
  readonly onSinglePrint?: (item: EmailListItem) => void;
  readonly onApplyViewOverride?: (
    viewId: string,
    action: 'manual_add' | 'manual_remove',
    messageIds: readonly string[],
  ) => void;
  readonly onOpenWaitingToSend?: () => void;
  readonly onCancelWaitingToSend?: (recordId: string) => void;
  readonly onEditWaitingToSend?: (item: WaitingToSendItemSummary) => void;
  readonly onConfirmExpiredWaitingToSend?: (recordId: string) => void;
  readonly onConfirmCalendarWaitingToSend?: (recordId: string) => void;
  readonly onCompleteFollowUp?: (followUpId: string) => void;
  readonly onCancelFollowUp?: (followUpId: string) => void;
  readonly onOpenWebReconnect?: (url: string) => void;
}

type FollowUpSection = {
  readonly key: 'due' | 'waiting';
  readonly label: string;
  readonly data: readonly MailFollowUpResource[];
};

function SwipeableDraftRow({
  item,
  color,
  showAccountColorBar,
  isOffline,
  horizontalPadding,
  openSwipeSide,
  resetKey,
  onOpenSwipeChange,
  now,
  onOpen,
  onDiscard,
}: {
  readonly item: MailDraftsViewItem;
  readonly color?: string;
  readonly showAccountColorBar: boolean;
  readonly isOffline: boolean;
  readonly horizontalPadding: number;
  readonly openSwipeSide: 'left' | 'right' | null;
  readonly resetKey?: string | number;
  readonly onOpenSwipeChange: (rowId: string, side: 'left' | 'right' | null) => void;
  readonly now?: Date;
  readonly onOpen: () => void;
  readonly onDiscard?: () => void | boolean | Promise<void | boolean>;
}) {
  const { theme } = useTheme();
  const { colors, typography } = theme;
  const rowKey = `${item.kind}:${item.id}`;

  const handleOpenSideChange = useCallback(
    (side: 'left' | 'right' | null) => {
      onOpenSwipeChange(rowKey, side);
    },
    [onOpenSwipeChange, rowKey],
  );

  const leftActions = useMemo<readonly SwipeableRowAction[]>(() => {
    if (!onDiscard) {
      return [];
    }
    const label = item.kind === 'draft' ? 'Discard' : 'Trash';
    return [
      {
        key: 'discard',
        label,
        tone: 'danger',
        kind: isOffline ? 'in-place' : 'removing',
        disabled: isOffline,
        accessibilityLabel: item.kind === 'draft' ? 'Discard draft' : 'Move draft to Trash',
        testID: `email-draft-swipe-discard-${item.id}`,
        commitTestID: `email-draft-swipe-commit-${item.id}`,
        icon: (fg) => <Trash2 size={16} color={fg} strokeWidth={1.9} />,
        onPress: onDiscard,
      },
    ];
  }, [isOffline, item.id, item.kind, onDiscard]);

  return (
    <SwipeableRow
      testID={`email-draft-swipe-container-${item.id}`}
      trayTestID={`email-draft-swipe-tray-${item.id}`}
      foregroundTestID={`email-draft-swipe-foreground-${item.id}`}
      panTestID={`email-draft-swipe-pan-${item.id}`}
      leftActions={leftActions}
      actionWidth={84}
      openSide={openSwipeSide}
      onOpenSideChange={handleOpenSideChange}
      enabled={Boolean(onDiscard)}
      resetKey={resetKey ?? rowKey}
      foregroundStyle={{ backgroundColor: colors.bgCanvas }}
    >
      <Pressable
        testID={`email-draft-row-${item.id}`}
        onPress={() => {
          if (openSwipeSide !== null) {
            onOpenSwipeChange(rowKey, null);
            return;
          }
          onOpen();
        }}
        accessibilityRole="button"
        style={({ pressed }) => [
          styles.specialRow,
          {
            borderBottomColor: colors.borderHairline,
            paddingHorizontal: horizontalPadding,
            backgroundColor: pressed ? colors.bgHover : colors.bgCanvas,
            borderLeftWidth: showAccountColorBar && color ? 3 : 0,
            borderLeftColor: color,
          },
        ]}
      >
        <View style={styles.specialRowTop}>
          <FileEdit size={14} color={colors.statusErr} strokeWidth={1.9} />
          <Text
            numberOfLines={1}
            style={[typography.bodyMedium, { color: colors.textPrimary, flex: 1 }]}
          >
            {item.subject || '(No subject)'}
          </Text>
          <Text style={[typography.micro, { color: colors.textMuted }]}>
            {formatEmailTimestamp(item.date, now)}
          </Text>
        </View>
        <Text numberOfLines={1} style={[typography.caption, { color: colors.textSecondary }]}>
          {item.snippet ||
            (item.to && item.to.length > 0
              ? `To: ${item.to.map((r) => r.name || r.address).join(', ')}`
              : 'Draft')}
        </Text>
      </Pressable>
    </SwipeableRow>
  );
}

/**
 * Virtualized Email list pane built strictly on `SectionList` and `FlatList`:
 * - Zero eager `<ScrollView>` row maps.
 * - Chronological views render Pinned top section (Inbox / All Inboxes under default sort)
 *   plus collapsible date buckets (`Today`, `Yesterday`, `This week`, `Last week`,
 *   `Earlier this month`, `Last month`, `<Month Year>`).
 * - Dedicated virtualized views for Follow-ups (Due + Waiting), Drafts, Scheduled,
 *   Server Outbox, and Local `"Waiting to send"` (1-tap Cancel/Edit + >=24h confirm).
 * - Gmail-style bulk bar + Snooze / Move / Mail Views picker sheets.
 */
export function EmailListPane({
  selection,
  items,
  accounts,
  folders,
  views,
  draftsViewItems = [],
  scheduledItems = [],
  serverOutboxItems = [],
  followUpsDue = [],
  followUpsWaiting = [],
  waitingToSendItems = [],
  senderPhotos,
  ownAddresses,
  instanceUrl,
  getAccessToken,
  fetchImpl,
  selectedItemId,
  selectedIds,
  sort = 'default',
  rowDensity,
  showAvatars,
  swipeLeftConfig,
  swipeRightConfig,
  isOffline,
  isLoading,
  hasMore,
  rowResetVersions,
  vipEmails,
  refreshControl,
  now,
  weekStart,
  timeZone,
  onLoadMore,
  onSelectItem,
  onToggleCheck,
  onLongPressItem,
  onClearSelection,
  onSelectAll,
  onOpenDraft,
  onDiscardDraftItem,
  onOpenFollowUp,
  onOpenScheduled,
  onOpenOutbox,
  onExecuteSwipeAction,
  onBulkAction,
  onSingleReply,
  onSingleReplyAll,
  onSingleForward,
  onSingleAddToTasks,
  onSingleAddToCalendar,
  onSingleToggleVip,
  onSinglePrint,
  onApplyViewOverride,
  onOpenWaitingToSend,
  onCancelWaitingToSend,
  onEditWaitingToSend,
  onConfirmExpiredWaitingToSend,
  onConfirmCalendarWaitingToSend,
  onCompleteFollowUp,
  onCancelFollowUp,
  onOpenWebReconnect,
}: EmailListPaneProps) {
  const { theme, colorScheme } = useTheme();
  const { colors, radii, spacing, surfaceMetrics, typography } = theme;
  const isDark = colorScheme === 'dark';

  const [collapsedSections, setCollapsedSections] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [openSwipe, setOpenSwipe] = useState<{
    readonly rowId: string;
    readonly side: 'left' | 'right';
  } | null>(null);
  const [snoozeModalTarget, setSnoozeModalTarget] = useState<
    | { readonly kind: 'single'; readonly item: EmailListItem }
    | { readonly kind: 'bulk' }
    | null
  >(null);
  const [moveModalTarget, setMoveModalTarget] = useState<
    | { readonly kind: 'single'; readonly item: EmailListItem }
    | { readonly kind: 'bulk' }
    | null
  >(null);
  const [viewsModalOpen, setViewsModalOpen] = useState(false);

  const folderRole = useMemo(
    () => resolveFolderRole(selection, folders),
    [selection, folders],
  );
  const showAccountColorBar = useMemo(
    () => isMultiAccountSelection(selection),
    [selection],
  );
  const accountColorMap = useMemo(() => {
    const map = new Map<string, string>();
    for (const acc of accounts) {
      if (acc.color) {
        map.set(acc.id, acc.color);
      }
    }
    return map;
  }, [accounts]);

  const errorAccounts = useMemo(() => {
    if (selection.kind === 'folder') {
      const folder = folders.find((f) => f.id === selection.id);
      if (!folder) {
        return [];
      }
      return accounts.filter(
        (a) =>
          a.id === folder.account_id &&
          (a.state === 'error' || a.state === 'reauthorization_required'),
      );
    }
    return accounts.filter(
      (a) => a.state === 'error' || a.state === 'reauthorization_required',
    );
  }, [accounts, folders, selection]);

  const reconnectUrl = useMemo(
    () => buildWebMailSettingsUrl(instanceUrl),
    [instanceUrl],
  );

  const pinnedFirst = useMemo(
    () => isPinnedFirstSelection(selection, folderRole, sort),
    [selection, folderRole, sort],
  );
  const groupChronologically = useMemo(
    () => shouldGroupByDate(selection, folderRole),
    [selection, folderRole],
  );

  const sections = useMemo<readonly EmailListSection[]>(
    () =>
      groupChronologically
        ? groupEmailListItems(items, {
            pinnedFirst,
            now,
            collapsedKeys: collapsedSections,
            weekStart,
            timeZone,
          })
        : [],
    [collapsedSections, groupChronologically, items, now, pinnedFirst, timeZone, weekStart],
  );

  const selectedItems = useMemo(
    () => items.filter((item) => selectedIds.has(item.id)),
    [items, selectedIds],
  );
  const anyUnread = useMemo(
    () => selectedItems.some((item) => !item.isRead),
    [selectedItems],
  );
  const allPinned = useMemo(
    () => selectedItems.length > 0 && selectedItems.every((item) => item.isPinned),
    [selectedItems],
  );
  const allFlagged = useMemo(
    () => selectedItems.length > 0 && selectedItems.every((item) => item.isFlagged),
    [selectedItems],
  );
  const currentMailView = useMemo(
    () =>
      selection.kind === 'mail_view'
        ? views.find((v) => v.id === selection.id)
        : undefined,
    [selection, views],
  );
  const overrideableViews = useMemo(
    () => views.filter((v) => canOverrideMailView(v)),
    [views],
  );
  const snoozePresets = useMemo(() => buildSnoozePresets(now), [now]);

  const toggleSection = useCallback((sectionKey: string) => {
    setCollapsedSections((prev) => {
      const next = new Set(prev);
      if (next.has(sectionKey)) {
        next.delete(sectionKey);
      } else {
        next.add(sectionKey);
      }
      return next;
    });
  }, []);

  const handleOpenSwipeChange = useCallback(
    (rowId: string, side: 'left' | 'right' | null) => {
      setOpenSwipe((prev) => {
        if (side === null) {
          return prev?.rowId === rowId ? null : prev;
        }
        return { rowId, side };
      });
    },
    [],
  );

  const handleCloseAllSwipes = useCallback(() => {
    setOpenSwipe((prev) => (prev === null ? prev : null));
  }, []);

  const handleRowSwipeAction = useCallback(
    (item: EmailListItem, action: ResolvedSwipeAction) => {
      if (action.requiresPicker === 'snooze') {
        setSnoozeModalTarget({ kind: 'single', item });
        return;
      }
      if (action.requiresPicker === 'move') {
        setMoveModalTarget({ kind: 'single', item });
        return;
      }
      return onExecuteSwipeAction(item, action);
    },
    [onExecuteSwipeAction],
  );

  const handleBulkBarAction = useCallback(
    (actionKind: MailTriageActionKind) => {
      if (actionKind === 'snooze') {
        setSnoozeModalTarget({ kind: 'bulk' });
        return;
      }
      if (actionKind === 'move') {
        setMoveModalTarget({ kind: 'bulk' });
        return;
      }
      onBulkAction(actionKind);
    },
    [onBulkAction],
  );

  const handleOpenDraftFromRow = useCallback(
    (item: EmailListItem) => {
      if (item.draftId && onOpenDraft) {
        onOpenDraft(item.draftId, item.accountId);
      }
    },
    [onOpenDraft],
  );

  const resolvedOwnAddresses = useMemo(
    () => ownAddresses ?? buildOwnMailAddressSet(accounts),
    [accounts, ownAddresses],
  );

  const renderStandardRow = useCallback(
    (item: EmailListItem, isLast: boolean) => {
      const correspondent = resolveEmailRowCorrespondent(item, resolvedOwnAddresses);
      const correspondentEmail = normalizeSenderEmail(correspondent?.address);
      const latestFromEmail = normalizeSenderEmail(item.from?.address);
      const isLatestFromCorrespondent =
        !correspondentEmail || !latestFromEmail || correspondentEmail === latestFromEmail;
      const avatar = resolveRowAvatar({
        sender: correspondent,
        messageId: isLatestFromCorrespondent ? item.latestMessageId : null,
        photos: senderPhotos,
        dmarcPassed: item.dmarcPassed,
        instanceUrl,
        isDark,
      });
      return (
        <EmailRow
          item={item}
          selected={selectedItemId === item.id}
          checked={selectedIds.has(item.id)}
          selectionMode={selectedIds.size > 0}
          isLast={isLast}
          rowDensity={rowDensity}
          showAvatar={showAvatars}
          avatar={avatar}
          avatarSender={correspondent}
          instanceUrl={instanceUrl}
          getAccessToken={getAccessToken}
          fetchImpl={fetchImpl}
          showAccountColorBar={showAccountColorBar}
          accountColor={accountColorMap.get(item.accountId)}
          selection={selection}
          folderRole={folderRole}
          swipeLeftConfig={swipeLeftConfig}
          swipeRightConfig={swipeRightConfig}
          isOffline={isOffline}
          openSwipeSide={openSwipe?.rowId === item.id ? openSwipe.side : null}
          resetKey={`${item.id}:${rowResetVersions?.[item.id] ?? 0}`}
          onOpenSwipeChange={handleOpenSwipeChange}
          onPress={onSelectItem}
          onLongPress={onLongPressItem}
          onToggleCheck={onToggleCheck}
          onOpenDraft={handleOpenDraftFromRow}
          onExecuteSwipeAction={handleRowSwipeAction}
          now={now}
        />
      );
    },
    [
      accountColorMap,
      fetchImpl,
      folderRole,
      getAccessToken,
      handleOpenDraftFromRow,
      handleOpenSwipeChange,
      handleRowSwipeAction,
      instanceUrl,
      isDark,
      isOffline,
      now,
      onLongPressItem,
      onSelectItem,
      onToggleCheck,
      openSwipe,
      resolvedOwnAddresses,
      rowDensity,
      rowResetVersions,
      selectedIds,
      selectedItemId,
      selection,
      senderPhotos,
      showAccountColorBar,
      showAvatars,
      swipeLeftConfig,
      swipeRightConfig,
    ],
  );

  const renderChronologicalItem = useCallback(
    ({ item, index, section }: SectionListRenderItemInfo<EmailListItem, EmailListSection>) =>
      renderStandardRow(item, index === section.data.length - 1),
    [renderStandardRow],
  );

  const renderSectionHeader = useCallback(
    ({ section }: { section: SectionListData<EmailListItem, EmailListSection> }) => {
      const isCollapsed = collapsedSections.has(section.key);
      return (
        <Pressable
          testID={`email-section-header-${section.key}`}
          onPress={() => toggleSection(section.key)}
          accessibilityRole="button"
          accessibilityLabel={`${section.label}, ${section.totalCount} items`}
          accessibilityState={{ expanded: !isCollapsed }}
          style={({ pressed }) => [
            styles.sectionHeader,
            {
              backgroundColor: pressed ? colors.bgHover : colors.bgSubtle,
              borderBottomColor: colors.borderHairline,
              paddingHorizontal: surfaceMetrics.contentPaddingHorizontal,
            },
          ]}
        >
          {isCollapsed ? (
            <ChevronRight size={14} color={colors.textMuted} strokeWidth={2} />
          ) : (
            <ChevronDown size={14} color={colors.textMuted} strokeWidth={2} />
          )}
          {section.kind === 'pinned' ? (
            <Pin size={12} color={colors.accentText} strokeWidth={2.2} />
          ) : null}
          <Text
            style={[
              typography.caption,
              styles.sectionHeaderTitle,
              {
                color:
                  section.kind === 'pinned' ? colors.accentText : colors.textSecondary,
              },
            ]}
          >
            {section.label}
          </Text>
          <Text
            testID={`email-section-count-${section.key}`}
            style={[typography.micro, styles.tabular, { color: colors.textMuted }]}
          >
            {String(section.totalCount)}
          </Text>
        </Pressable>
      );
    },
    [
      collapsedSections,
      colors.accentText,
      colors.bgHover,
      colors.bgSubtle,
      colors.borderHairline,
      colors.textMuted,
      colors.textSecondary,
      surfaceMetrics.contentPaddingHorizontal,
      toggleSection,
      typography.caption,
      typography.micro,
    ],
  );

  const expiredWaitingCount = useMemo(
    () => waitingToSendItems.filter((w) => w.isExpired24h).length,
    [waitingToSendItems],
  );

  const listHeaderBanners = (
    <View>
      {waitingToSendItems.length > 0 && selection.kind !== 'waiting_to_send' ? (
        <Pressable
          testID="email-waiting-to-send-banner"
          onPress={onOpenWaitingToSend}
          accessibilityRole="button"
          accessibilityLabel={`Waiting to send: ${waitingToSendItems.length} queued on this device`}
          style={({ pressed }) => [
            styles.topBanner,
            {
              backgroundColor: pressed ? colors.bgHover : colors.bgSubtle,
              borderBottomColor: colors.borderHairline,
              paddingHorizontal: surfaceMetrics.contentPaddingHorizontal,
            },
          ]}
        >
          <UploadCloud
            size={15}
            color={expiredWaitingCount > 0 ? colors.statusWarn : colors.accentText}
            strokeWidth={2}
          />
          <View style={styles.bannerCopy}>
            <Text
              numberOfLines={1}
              style={[typography.caption, { color: colors.textPrimary, fontWeight: '600' }]}
            >
              {`Waiting to send · ${waitingToSendItems.length}`}
            </Text>
            <Text
              numberOfLines={1}
              style={[typography.micro, { color: colors.textSecondary }]}
            >
              {expiredWaitingCount > 0
                ? `${expiredWaitingCount} waiting >24h — tap to confirm or cancel`
                : 'Queued locally on this device · Tap to Cancel or Edit'}
            </Text>
          </View>
          <ChevronRight size={15} color={colors.textMuted} strokeWidth={1.8} />
        </Pressable>
      ) : null}

      {errorAccounts.length > 0 ? (
        <Pressable
          testID="email-account-reconnect-banner"
          disabled={!reconnectUrl || !onOpenWebReconnect}
          onPress={() => {
            if (reconnectUrl && onOpenWebReconnect) {
              onOpenWebReconnect(reconnectUrl);
            }
          }}
          accessibilityRole="button"
          accessibilityLabel="Account sync error. Reconnect on the web."
          style={[
            styles.topBanner,
            {
              backgroundColor: colors.bgElevated,
              borderBottomColor: colors.statusErr,
              paddingHorizontal: surfaceMetrics.contentPaddingHorizontal,
            },
          ]}
        >
          <AlertTriangle size={15} color={colors.statusErr} strokeWidth={2} />
          <View style={styles.bannerCopy}>
            <Text
              numberOfLines={1}
              style={[typography.caption, { color: colors.textPrimary, fontWeight: '600' }]}
            >
              {errorAccounts.length === 1
                ? `${errorAccounts[0]!.email} needs attention`
                : `${errorAccounts.length} Mail Accounts need attention`}
            </Text>
            <Text numberOfLines={1} style={[typography.micro, { color: colors.accentText }]}>
              Reconnect on the web
            </Text>
          </View>
          <ExternalLink size={14} color={colors.accentText} strokeWidth={2} />
        </Pressable>
      ) : null}
    </View>
  );

  const listFooter = hasMore ? (
    <View style={styles.footerLoading}>
      <ActivityIndicator size="small" color={colors.accent} />
    </View>
  ) : (
    <View style={styles.footerSpacer} />
  );

  const renderEmptyState = (title: string, subtitle: string) => (
    <View testID="email-empty-state" style={[styles.emptyState, { padding: spacing.xxl }]}>
      <Inbox size={26} color={colors.textMuted} strokeWidth={1.6} />
      <Text style={[typography.bodyMedium, { color: colors.textPrimary }]}>{title}</Text>
      <Text
        style={[
          typography.secondary,
          styles.emptySubtitle,
          { color: colors.textSecondary },
        ]}
      >
        {subtitle}
      </Text>
    </View>
  );

  // Move destination folders scoped to the target account(s).
  // Moving messages across different Mail accounts in one batch is unsupported by IMAP/SMTP.
  const isMultiAccountBulkMove = useMemo(() => {
    if (moveModalTarget?.kind !== 'bulk') {
      return false;
    }
    const accountIds = new Set(selectedItems.map((i) => i.accountId).filter(Boolean));
    return accountIds.size > 1;
  }, [moveModalTarget, selectedItems]);

  const moveCandidateFolders = useMemo(() => {
    if (isMultiAccountBulkMove) {
      return [];
    }
    const targetAccountId =
      moveModalTarget?.kind === 'single'
        ? moveModalTarget.item.accountId
        : selectedItems[0]?.accountId;
    return folders.filter(
      (f) => f.selectable && (!targetAccountId || f.account_id === targetAccountId),
    );
  }, [folders, isMultiAccountBulkMove, moveModalTarget, selectedItems]);

  const typedRefreshControl = refreshControl as
    | React.ReactElement<RefreshControlProps>
    | undefined;

  const isDraftsView =
    (selection.kind === 'unified' && selection.id === 'drafts') ||
    (selection.kind === 'folder' && folderRole === 'drafts');

  const listBranchKey = useMemo(() => {
    if (selection.kind === 'waiting_to_send') {
      return 'waiting_to_send';
    }
    if (selection.kind === 'outbox') {
      return 'outbox';
    }
    if (selection.kind === 'follow_ups') {
      return 'follow_ups';
    }
    if (selection.kind === 'scheduled') {
      return 'scheduled';
    }
    if (isDraftsView) {
      return 'drafts';
    }
    return groupChronologically ? 'chronological' : 'flat';
  }, [groupChronologically, isDraftsView, selection.kind]);

  const listContainerKey = useMemo(
    () => `${listBranchKey}:${serializeMailSelection(selection)}`,
    [listBranchKey, selection],
  );

  // VirtualizedList (SectionList & FlatList) shallow-compares `data`/`sections` and
  // `extraData`, so passing `senderPhotos`, selection, and swipe state via `extraData`
  // guarantees newly added/updated Contact photos backfill immediately across already-mounted rows.
  const listExtraData = useMemo(
    () => ({
      selection,
      senderPhotos,
      resolvedOwnAddresses,
      instanceUrl,
      selectedItemId,
      selectedIds,
      openSwipe,
      rowDensity,
      showAvatars,
      showAccountColorBar,
      isOffline,
      isDark,
      swipeLeftConfig,
      swipeRightConfig,
      collapsedSections,
      rowResetVersions,
    }),
    [
      collapsedSections,
      instanceUrl,
      isDark,
      isOffline,
      openSwipe,
      resolvedOwnAddresses,
      rowDensity,
      rowResetVersions,
      selectedIds,
      selectedItemId,
      selection,
      senderPhotos,
      showAccountColorBar,
      showAvatars,
      swipeLeftConfig,
      swipeRightConfig,
    ],
  );

  const draftsExtraData = useMemo(
    () => ({
      openSwipe,
      isOffline,
      showAccountColorBar,
      rowResetVersions,
    }),
    [isOffline, openSwipe, rowResetVersions, showAccountColorBar],
  );

  const renderActiveList = () => {
    // 1. Local "Waiting to send" (Pending Changes) — visually distinct from server Outbox
    if (selection.kind === 'waiting_to_send') {
      return (
        <FlatList
          testID="email-waiting-to-send-list"
          data={waitingToSendItems}
          keyExtractor={(item) => item.recordId}
          refreshControl={typedRefreshControl}
          removeClippedSubviews={false}
          ListHeaderComponent={
            <View
              style={[
                styles.specialHeader,
                {
                  backgroundColor: colors.bgSubtle,
                  borderBottomColor: colors.borderHairline,
                  paddingHorizontal: surfaceMetrics.contentPaddingHorizontal,
                },
              ]}
            >
              <UploadCloud size={15} color={colors.accentText} strokeWidth={2} />
              <Text style={[typography.caption, { color: colors.textSecondary, flex: 1 }]}>
                Pending Changes stored on this device. Separate from server Outbox.
              </Text>
            </View>
          }
          ListEmptyComponent={renderEmptyState(
            'Nothing waiting to send',
            'Emails queued offline appear here until sent or cancelled.',
          )}
          renderItem={({ item }: ListRenderItemInfo<WaitingToSendItemSummary>) => (
            <View
              testID={`email-wts-row-${item.recordId}`}
              style={[
                styles.specialRow,
                {
                  borderBottomColor: colors.borderHairline,
                  paddingHorizontal: surfaceMetrics.contentPaddingHorizontal,
                  backgroundColor: colors.bgCanvas,
                },
              ]}
            >
              <View style={styles.specialRowTop}>
                <Text
                  numberOfLines={1}
                  style={[typography.bodyMedium, { color: colors.textPrimary, flex: 1 }]}
                >
                  {item.subject}
                </Text>
                <Text style={[typography.micro, { color: colors.textMuted }]}>
                  {formatEmailTimestamp(item.createdAt, now)}
                </Text>
              </View>
              <Text
                numberOfLines={1}
                style={[typography.caption, { color: colors.textSecondary }]}
              >
                {`To: ${item.recipientsLabel}`}
              </Text>
              {item.isExpired24h ? (
                <Text
                  testID={`email-wts-expired-notice-${item.recordId}`}
                  style={[typography.caption, { color: colors.statusWarn }]}
                >
                  Queued over 24 hours ago — confirm manually before sending.
                </Text>
              ) : item.requiresForegroundCalendarConfirm ? (
                <Text
                  testID={`email-wts-invite-notice-${item.recordId}`}
                  style={[typography.caption, { color: colors.statusWarn }]}
                >
                  Includes calendar invite — confirm while app is open to send.
                </Text>
              ) : item.lastError ? (
                <Text style={[typography.caption, { color: colors.statusErr }]}>
                  {item.lastError}
                </Text>
              ) : null}

              <View style={styles.specialActionsRow}>
                {item.isExpired24h && onConfirmExpiredWaitingToSend ? (
                  <Pressable
                    testID={`email-wts-confirm-24h-${item.recordId}`}
                    onPress={() => onConfirmExpiredWaitingToSend(item.recordId)}
                    accessibilityRole="button"
                    style={[
                      styles.pillAction,
                      { backgroundColor: colors.accent, borderRadius: radii.xs },
                    ]}
                  >
                    <Text style={[typography.caption, { color: colors.accentFg, fontWeight: '600' }]}>
                      Send now
                    </Text>
                  </Pressable>
                ) : null}

                {item.requiresForegroundCalendarConfirm && onConfirmCalendarWaitingToSend ? (
                  <Pressable
                    testID={`email-wts-confirm-invite-${item.recordId}`}
                    onPress={() => onConfirmCalendarWaitingToSend(item.recordId)}
                    accessibilityRole="button"
                    style={[
                      styles.pillAction,
                      { backgroundColor: colors.accent, borderRadius: radii.xs },
                    ]}
                  >
                    <Text style={[typography.caption, { color: colors.accentFg, fontWeight: '600' }]}>
                      Confirm & Send
                    </Text>
                  </Pressable>
                ) : null}

                {onEditWaitingToSend ? (
                  <Pressable
                    testID={`email-wts-edit-${item.recordId}`}
                    onPress={() => onEditWaitingToSend(item)}
                    accessibilityRole="button"
                    style={[
                      styles.pillActionOutline,
                      { borderColor: colors.borderStrong, borderRadius: radii.xs },
                    ]}
                  >
                    <Text style={[typography.caption, { color: colors.textPrimary }]}>Edit</Text>
                  </Pressable>
                ) : null}

                {onCancelWaitingToSend ? (
                  <Pressable
                    testID={`email-wts-cancel-${item.recordId}`}
                    onPress={() => onCancelWaitingToSend(item.recordId)}
                    accessibilityRole="button"
                    style={[
                      styles.pillActionOutline,
                      { borderColor: colors.statusErr, borderRadius: radii.xs },
                    ]}
                  >
                    <Text style={[typography.caption, { color: colors.statusErr }]}>Cancel</Text>
                  </Pressable>
                ) : null}
              </View>
            </View>
          )}
        />
      );
    }

    // 2. Server Outbox (distinct from local Waiting to send)
    if (selection.kind === 'outbox') {
      return (
        <FlatList
          testID="email-server-outbox-list"
          data={serverOutboxItems}
          keyExtractor={(item) => item.id}
          refreshControl={typedRefreshControl}
          removeClippedSubviews={false}
          ListHeaderComponent={listHeaderBanners}
          ListEmptyComponent={renderEmptyState(
            'Server Outbox is clear',
            'Messages queued on your Outpost server appear here.',
          )}
          renderItem={({ item }: ListRenderItemInfo<MailOutboxResource>) => (
            <Pressable
              testID={`email-outbox-row-${item.id}`}
              onPress={() => onOpenOutbox?.(item)}
              accessibilityRole="button"
              style={({ pressed }) => [
                styles.specialRow,
                {
                  borderBottomColor: colors.borderHairline,
                  paddingHorizontal: surfaceMetrics.contentPaddingHorizontal,
                  backgroundColor: pressed ? colors.bgHover : colors.bgCanvas,
                },
              ]}
            >
              <View style={styles.specialRowTop}>
                <Send size={14} color={colors.statusWarn} strokeWidth={1.9} />
                <Text
                  numberOfLines={1}
                  style={[typography.bodyMedium, { color: colors.textPrimary, flex: 1 }]}
                >
                  {item.subject || '(No subject)'}
                </Text>
                <Text style={[typography.micro, { color: colors.statusWarn }]}>
                  {item.status}
                </Text>
              </View>
              <Text
                numberOfLines={1}
                style={[typography.caption, { color: colors.textSecondary }]}
              >
                {item.last_error || item.snippet || `Deliver at ${formatEmailTimestamp(item.deliver_at, now)}`}
              </Text>
            </Pressable>
          )}
        />
      );
    }

    // 3. Follow-ups (Due + Waiting sections)
    if (selection.kind === 'follow_ups') {
      const followUpSections: FollowUpSection[] = [];
      if (followUpsDue.length > 0) {
        followUpSections.push({ key: 'due', label: 'Due', data: followUpsDue });
      }
      if (followUpsWaiting.length > 0) {
        followUpSections.push({ key: 'waiting', label: 'Waiting', data: followUpsWaiting });
      }
      return (
        <SectionList<MailFollowUpResource, FollowUpSection>
          testID="email-followups-list"
          sections={followUpSections}
          keyExtractor={(item) => item.id}
          refreshControl={typedRefreshControl}
          removeClippedSubviews={false}
          ListHeaderComponent={listHeaderBanners}
          ListEmptyComponent={renderEmptyState(
            'No follow-up reminders',
            'Sent messages waiting on a reply will appear here.',
          )}
          renderSectionHeader={({ section }) => (
            <View
              testID={`email-followups-section-${section.key}`}
              style={[
                styles.sectionHeader,
                {
                  backgroundColor: colors.bgSubtle,
                  borderBottomColor: colors.borderHairline,
                  paddingHorizontal: surfaceMetrics.contentPaddingHorizontal,
                },
              ]}
            >
              <AlarmClock
                size={13}
                color={section.key === 'due' ? colors.statusWarn : colors.textMuted}
                strokeWidth={2}
              />
              <Text
                style={[
                  typography.caption,
                  styles.sectionHeaderTitle,
                  { color: section.key === 'due' ? colors.statusWarn : colors.textSecondary },
                ]}
              >
                {section.label}
              </Text>
              <Text style={[typography.micro, styles.tabular, { color: colors.textMuted }]}>
                {String(section.data.length)}
              </Text>
            </View>
          )}
          renderItem={({ item }) => (
            <Pressable
              testID={`email-followup-row-${item.id}`}
              onPress={() => onOpenFollowUp?.(item)}
              accessibilityRole="button"
              style={({ pressed }) => [
                styles.specialRow,
                {
                  borderBottomColor: colors.borderHairline,
                  paddingHorizontal: surfaceMetrics.contentPaddingHorizontal,
                  backgroundColor: pressed ? colors.bgHover : colors.bgCanvas,
                },
              ]}
            >
              <View style={styles.specialRowTop}>
                <Text
                  numberOfLines={1}
                  style={[typography.bodyMedium, { color: colors.textPrimary, flex: 1 }]}
                >
                  {item.subject || '(No subject)'}
                </Text>
                <Text style={[typography.micro, { color: colors.textMuted }]}>
                  {formatEmailTimestamp(item.remind_at, now)}
                </Text>
              </View>
              <Text numberOfLines={1} style={[typography.caption, { color: colors.textSecondary }]}>
                {item.to.map((r) => r.name || r.address).join(', ') || item.snippet || ''}
              </Text>
              <View style={styles.specialActionsRow}>
                {onCompleteFollowUp ? (
                  <Pressable
                    testID={`email-followup-done-${item.id}`}
                    onPress={() => onCompleteFollowUp(item.id)}
                    accessibilityRole="button"
                    style={[
                      styles.pillActionOutline,
                      { borderColor: colors.borderStrong, borderRadius: radii.xs },
                    ]}
                  >
                    <Text style={[typography.caption, { color: colors.accentText }]}>
                      Mark done
                    </Text>
                  </Pressable>
                ) : null}
                {onCancelFollowUp ? (
                  <Pressable
                    testID={`email-followup-cancel-${item.id}`}
                    onPress={() => onCancelFollowUp(item.id)}
                    accessibilityRole="button"
                    style={[
                      styles.pillActionOutline,
                      { borderColor: colors.borderHairline, borderRadius: radii.xs },
                    ]}
                  >
                    <Text style={[typography.caption, { color: colors.textSecondary }]}>
                      Cancel
                    </Text>
                  </Pressable>
                ) : null}
              </View>
            </Pressable>
          )}
        />
      );
    }

    // 4. Scheduled sends
    if (selection.kind === 'scheduled') {
      return (
        <FlatList
          testID="email-scheduled-list"
          data={scheduledItems}
          keyExtractor={(item) => item.id}
          refreshControl={typedRefreshControl}
          removeClippedSubviews={false}
          ListHeaderComponent={listHeaderBanners}
          ListEmptyComponent={renderEmptyState(
            'No scheduled messages',
            'Messages scheduled to send later will appear here.',
          )}
          renderItem={({ item }: ListRenderItemInfo<MailOutboxResource>) => (
            <Pressable
              testID={`email-scheduled-row-${item.id}`}
              onPress={() => onOpenScheduled?.(item)}
              accessibilityRole="button"
              style={({ pressed }) => [
                styles.specialRow,
                {
                  borderBottomColor: colors.borderHairline,
                  paddingHorizontal: surfaceMetrics.contentPaddingHorizontal,
                  backgroundColor: pressed ? colors.bgHover : colors.bgCanvas,
                },
              ]}
            >
              <View style={styles.specialRowTop}>
                <CalendarClock size={14} color={colors.accentText} strokeWidth={1.9} />
                <Text
                  numberOfLines={1}
                  style={[typography.bodyMedium, { color: colors.textPrimary, flex: 1 }]}
                >
                  {item.subject || '(No subject)'}
                </Text>
                <Text style={[typography.micro, { color: colors.accentText }]}>
                  {formatEmailTimestamp(item.deliver_at, now)}
                </Text>
              </View>
              <Text numberOfLines={1} style={[typography.caption, { color: colors.textSecondary }]}>
                {item.snippet || (item.recipients ?? []).join(', ')}
              </Text>
            </Pressable>
          )}
        />
      );
    }

    // 5. Drafts view (non-chronological FlatList; scoped to account when viewing a single-account Drafts folder)
    if (isDraftsView) {
      const targetDraftFolder =
        selection.kind === 'folder'
          ? folders.find((f) => f.id === selection.id) ?? null
          : null;
      const scopedDrafts = targetDraftFolder
        ? draftsViewItems.filter((item) => item.account_id === targetDraftFolder.account_id)
        : draftsViewItems;

      return (
        <FlatList
          testID="email-drafts-list"
          data={scopedDrafts}
          extraData={draftsExtraData}
          keyExtractor={(item) => `${item.kind}:${item.id}`}
          refreshControl={typedRefreshControl}
          onScrollBeginDrag={handleCloseAllSwipes}
          removeClippedSubviews={false}
          ListHeaderComponent={listHeaderBanners}
          ListEmptyComponent={renderEmptyState(
            'No drafts',
            'Unsent drafts across your accounts appear here.',
          )}
          renderItem={({ item }: ListRenderItemInfo<MailDraftsViewItem>) => {
            const draftKey = `${item.kind}:${item.id}`;
            return (
              <SwipeableDraftRow
                item={item}
                color={accountColorMap.get(item.account_id)}
                showAccountColorBar={showAccountColorBar}
                isOffline={isOffline}
                horizontalPadding={surfaceMetrics.contentPaddingHorizontal}
                openSwipeSide={openSwipe?.rowId === draftKey ? openSwipe.side : null}
                resetKey={`${draftKey}:${rowResetVersions?.[draftKey] ?? 0}`}
                onOpenSwipeChange={handleOpenSwipeChange}
                now={now}
                onOpen={() => onOpenDraft?.(item.id, item.account_id)}
                onDiscard={onDiscardDraftItem ? () => onDiscardDraftItem(item) : undefined}
              />
            );
          }}
        />
      );
    }

    // 6. Standard chronological mail list (SectionList with Pinned + collapsible date buckets)
    if (groupChronologically) {
      return (
        <SectionList<EmailListItem, EmailListSection>
          testID="email-section-list"
          sections={sections}
          extraData={listExtraData}
          keyExtractor={(item) => item.id}
          renderItem={renderChronologicalItem}
          renderSectionHeader={renderSectionHeader}
          stickySectionHeadersEnabled={false}
          refreshControl={typedRefreshControl}
          onScrollBeginDrag={handleCloseAllSwipes}
          ListHeaderComponent={listHeaderBanners}
          ListFooterComponent={listFooter}
          ListEmptyComponent={
            isLoading ? (
              <View testID="email-loading-state" style={styles.loadingState}>
                <ActivityIndicator size="small" color={colors.accent} />
                <Text style={[typography.secondary, { color: colors.textSecondary }]}>
                  Loading mail…
                </Text>
              </View>
            ) : (
              renderEmptyState('No messages here', 'Everything in this mailbox is clear.')
            )
          }
          onEndReached={hasMore ? onLoadMore : undefined}
          onEndReachedThreshold={0.4}
          removeClippedSubviews={false}
          initialNumToRender={16}
          maxToRenderPerBatch={12}
          windowSize={9}
        />
      );
    }

    // 7. Flat virtualized fallback
    return (
      <FlatList
        testID="email-flat-list"
        data={items}
        extraData={listExtraData}
        keyExtractor={(item) => item.id}
        renderItem={({ item, index }) => renderStandardRow(item, index === items.length - 1)}
        refreshControl={typedRefreshControl}
        onScrollBeginDrag={handleCloseAllSwipes}
        ListHeaderComponent={listHeaderBanners}
        ListFooterComponent={listFooter}
        ListEmptyComponent={renderEmptyState(
          'No messages here',
          'Everything in this mailbox is clear.',
        )}
        onEndReached={hasMore ? onLoadMore : undefined}
        onEndReachedThreshold={0.4}
        removeClippedSubviews={false}
        initialNumToRender={16}
        maxToRenderPerBatch={12}
        windowSize={9}
      />
    );
  };

  const singleSelectedItem = selectedItems.length === 1 ? selectedItems[0]! : null;
  const singleCorrespondent = useMemo(
    () =>
      singleSelectedItem
        ? resolveEmailRowCorrespondent(singleSelectedItem, resolvedOwnAddresses) ??
          singleSelectedItem.from
        : null,
    [resolvedOwnAddresses, singleSelectedItem],
  );
  const singleSenderEmail = normalizeSenderEmail(singleCorrespondent?.address);
  const singleSenderIsVip = Boolean(
    singleSenderEmail && vipEmails?.has(singleSenderEmail),
  );

  const snoozeSheetActions = useMemo<readonly ActionSheetAction[]>(
    () =>
      snoozePresets.map((preset) => ({
        id: preset.id,
        label: preset.label,
        detail: preset.subtitle,
        icon: Clock,
        testID: `email-snooze-preset-${preset.id}`,
        dismissOnPress: false,
        onPress: () => {
          const target = snoozeModalTarget;
          setSnoozeModalTarget(null);
          if (!target) {
            return;
          }
          onBulkAction('snooze', {
            wakeAt: preset.wakeAt,
            ...(target.kind === 'single' ? { targetItem: target.item } : {}),
          });
        },
      })),
    [onBulkAction, snoozeModalTarget, snoozePresets],
  );

  return (
    <View testID="email-list-pane" style={styles.root}>
      <View
        key={listContainerKey}
        testID={`email-list-container-${listContainerKey}`}
        style={styles.listBody}
      >
        {renderActiveList()}
      </View>

      {selectedIds.size > 0 ? (
        <EmailBulkBar
          selectedCount={selectedIds.size}
          totalCount={items.length}
          folderRole={folderRole}
          anyUnread={anyUnread}
          allPinned={allPinned}
          allFlagged={allFlagged}
          isOffline={isOffline}
          canEditViews={overrideableViews.length > 0 && Boolean(onApplyViewOverride)}
          currentMailViewName={currentMailView?.name}
          currentMailViewSupportsOverrides={
            currentMailView ? canOverrideMailView(currentMailView) : false
          }
          conversationMode={(selectedItems[0] ?? items[0])?.mode === 'grouped'}
          singleSubject={singleSelectedItem?.subject}
          singleHasSender={Boolean(singleSenderEmail)}
          singleSenderIsVip={singleSenderIsVip}
          onClearSelection={onClearSelection}
          onSelectAll={onSelectAll}
          onAction={handleBulkBarAction}
          onOpenViewsPicker={() => setViewsModalOpen(true)}
          onRemoveFromCurrentView={() => {
            if (currentMailView && onApplyViewOverride) {
              const ids = selectedItems.flatMap((i) => i.messageIds);
              onApplyViewOverride(currentMailView.id, 'manual_remove', ids);
            }
          }}
          onSingleReply={
            singleSelectedItem && onSingleReply
              ? () => onSingleReply(singleSelectedItem)
              : undefined
          }
          onSingleReplyAll={
            singleSelectedItem && onSingleReplyAll
              ? () => onSingleReplyAll(singleSelectedItem)
              : undefined
          }
          onSingleForward={
            singleSelectedItem && onSingleForward
              ? () => onSingleForward(singleSelectedItem)
              : undefined
          }
          onSingleAddToTasks={
            singleSelectedItem && onSingleAddToTasks
              ? () => onSingleAddToTasks(singleSelectedItem)
              : undefined
          }
          onSingleAddToCalendar={
            singleSelectedItem && onSingleAddToCalendar
              ? () => onSingleAddToCalendar(singleSelectedItem)
              : undefined
          }
          onSingleToggleVip={
            singleSelectedItem && onSingleToggleVip
              ? () => onSingleToggleVip(singleSelectedItem)
              : undefined
          }
          onSinglePrint={
            singleSelectedItem && onSinglePrint
              ? () => onSinglePrint(singleSelectedItem)
              : undefined
          }
        />
      ) : null}

      {/* Snooze preset picker sheet */}
      <ActionSheet
        visible={snoozeModalTarget !== null}
        title="Snooze until"
        actions={snoozeSheetActions}
        onDismiss={() => setSnoozeModalTarget(null)}
        testID="email-snooze"
        sheetTestID="email-snooze-modal"
        backdropAccessibilityLabel="Close snooze picker"
        tabletMaxWidth={360}
      />

      {/* Move to folder picker sheet */}
      <SwipeDismissSheet
        visible={moveModalTarget !== null}
        onDismiss={() => setMoveModalTarget(null)}
        testID="email-move"
        sheetTestID="email-move-modal"
        backdropAccessibilityLabel="Close move picker"
        tabletMaxWidth={380}
      >
        <Text style={[typography.bodyMedium, styles.modalTitle, { color: colors.textPrimary }]}>
          Move to folder
        </Text>
        <SwipeDismissSheetScrollView>
          {isMultiAccountBulkMove ? (
            <Text
              testID="email-move-multi-account-notice"
              style={[typography.secondary, { color: colors.textSecondary, padding: spacing.md }]}
            >
              Select messages from a single account to move them to a folder.
            </Text>
          ) : null}
          {moveCandidateFolders.map((folder) => (
            <Pressable
              key={folder.id}
              testID={`email-move-folder-${folder.id}`}
              onPress={() => {
                const target = moveModalTarget;
                setMoveModalTarget(null);
                onBulkAction('move', {
                  destinationFolderId: folder.id,
                  ...(target?.kind === 'single' ? { targetItem: target.item } : {}),
                });
              }}
              accessibilityRole="button"
              style={({ pressed }) => [
                styles.modalRow,
                pressed && { backgroundColor: colors.bgHover },
              ]}
            >
              <Folder size={16} color={colors.textSecondary} strokeWidth={1.85} />
              <Text style={[typography.body, { color: colors.textPrimary }]}>
                {folderDisplayLabel(folder)}
              </Text>
            </Pressable>
          ))}
        </SwipeDismissSheetScrollView>
      </SwipeDismissSheet>

      {/* Mail Views manual override picker (excludes VIP, which is sender-managed) */}
      <SwipeDismissSheet
        visible={viewsModalOpen}
        onDismiss={() => setViewsModalOpen(false)}
        testID="email-views-picker"
        sheetTestID="email-views-picker-modal"
        backdropAccessibilityLabel="Close Mail Views picker"
        tabletMaxWidth={380}
      >
        <Text style={[typography.bodyMedium, styles.modalTitle, { color: colors.textPrimary }]}>
          Mail Views
        </Text>
        <Text
          style={[
            typography.micro,
            { color: colors.textMuted, paddingHorizontal: 16, paddingBottom: 6 },
          ]}
        >
          Add or remove selected mail from a view. VIP is managed per sender.
        </Text>
        <HairlineDivider />
        <SwipeDismissSheetScrollView>
          {overrideableViews.map((view) => {
            const ids = selectedItems.flatMap((i) => i.messageIds);
            return (
              <View key={view.id} style={styles.viewOverrideRow}>
                <Layers size={15} color={colors.textSecondary} strokeWidth={1.8} />
                <Text
                  numberOfLines={1}
                  style={[typography.body, { color: colors.textPrimary, flex: 1 }]}
                >
                  {view.name}
                </Text>
                <Pressable
                  testID={`email-view-override-add-${view.id}`}
                  onPress={() => {
                    setViewsModalOpen(false);
                    onApplyViewOverride?.(view.id, 'manual_add', ids);
                  }}
                  accessibilityRole="button"
                  style={[
                    styles.pillActionOutline,
                    { borderColor: colors.accentText, borderRadius: radii.xs },
                  ]}
                >
                  <Check size={12} color={colors.accentText} strokeWidth={2.2} />
                  <Text style={[typography.micro, { color: colors.accentText }]}>Add</Text>
                </Pressable>
                <Pressable
                  testID={`email-view-override-remove-${view.id}`}
                  onPress={() => {
                    setViewsModalOpen(false);
                    onApplyViewOverride?.(view.id, 'manual_remove', ids);
                  }}
                  accessibilityRole="button"
                  style={[
                    styles.pillActionOutline,
                    { borderColor: colors.borderStrong, borderRadius: radii.xs },
                  ]}
                >
                  <Text style={[typography.micro, { color: colors.textSecondary }]}>Remove</Text>
                </Pressable>
              </View>
            );
          })}
        </SwipeDismissSheetScrollView>
      </SwipeDismissSheet>
    </View>
  );
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
    minHeight: 0,
    minWidth: 0,
    position: 'relative',
  },
  listBody: {
    flex: 1,
    minHeight: 0,
  },
  sectionHeader: {
    minHeight: 32,
    borderBottomWidth: 1,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  sectionHeaderTitle: {
    fontWeight: '600',
    flex: 1,
  },
  tabular: {
    fontVariant: ['tabular-nums'],
  },
  topBanner: {
    minHeight: 44,
    borderBottomWidth: 1,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    paddingVertical: 8,
  },
  bannerCopy: {
    flex: 1,
    minWidth: 0,
    gap: 1,
  },
  specialHeader: {
    minHeight: 38,
    borderBottomWidth: 1,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingVertical: 8,
  },
  specialRow: {
    borderBottomWidth: 1,
    paddingVertical: 12,
    gap: 4,
  },
  specialRowTop: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  specialActionsRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 8,
    marginTop: 6,
  },
  pillAction: {
    minHeight: 32,
    paddingHorizontal: 10,
    alignItems: 'center',
    justifyContent: 'center',
    flexDirection: 'row',
    gap: 4,
  },
  pillActionOutline: {
    minHeight: 30,
    paddingHorizontal: 9,
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center',
    flexDirection: 'row',
    gap: 4,
  },
  loadingState: {
    paddingVertical: 40,
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
  },
  emptyState: {
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
  },
  emptySubtitle: {
    textAlign: 'center',
  },
  footerLoading: {
    paddingVertical: 16,
    alignItems: 'center',
  },
  footerSpacer: {
    height: 24,
  },
  modalTitle: {
    paddingHorizontal: 16,
    paddingVertical: 8,
  },
  modalRow: {
    minHeight: 44,
    paddingHorizontal: 16,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
  },
  modalRowCopy: {
    flex: 1,
  },
  viewOverrideRow: {
    minHeight: 44,
    paddingHorizontal: 16,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
});
