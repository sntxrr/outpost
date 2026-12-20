import * as Haptics from 'expo-haptics';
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
  X,
} from 'lucide-react-native';
import React, { useCallback, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Animated,
  FlatList,
  Modal,
  Pressable,
  SectionList,
  StyleSheet,
  Text,
  View,
  type GestureResponderEvent,
  type ListRenderItemInfo,
  type RefreshControlProps,
  type SectionListData,
  type SectionListRenderItemInfo,
} from 'react-native';

import { HairlineDivider, shadowTokenToStyle } from '@/surfaces';
import { useTheme } from '@/theme';

import {
  buildWebMailSettingsUrl,
  type MailSwipeAction,
} from '../settings/mail-settings-service';
import { EmailBulkBar } from './EmailBulkBar';
import { EmailRow } from './EmailRow';
import type { MailRowDensity } from './mail-preferences';
import {
  buildSnoozePresets,
  canOverrideMailView,
  folderDisplayLabel,
  formatEmailTimestamp,
  groupEmailListItems,
  isMultiAccountSelection,
  isPinnedFirstSelection,
  resolveFolderRole,
  resolveRowAvatar,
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
  type SenderPhoto,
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
  readonly senderPhotos?: ReadonlyMap<string, SenderPhoto>;
  readonly remoteImageAllowlist?: ReadonlySet<string>;
  readonly instanceUrl?: string | null;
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
  readonly statusBanner?: string | null;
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
  readonly onDiscardDraftItem?: (item: MailDraftsViewItem) => void;
  readonly onOpenFollowUp?: (item: MailFollowUpResource) => void;
  readonly onOpenScheduled?: (item: MailOutboxResource) => void;
  readonly onOpenOutbox?: (item: MailOutboxResource) => void;
  readonly onExecuteSwipeAction: (item: EmailListItem, action: ResolvedSwipeAction) => void;
  readonly onBulkAction: (actionKind: MailTriageActionKind, extra?: {
    readonly destinationFolderId?: string;
    readonly wakeAt?: string;
    readonly targetItem?: EmailListItem;
  }) => void;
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
  readonly onDismissStatusBanner?: () => void;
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
  now,
  onOpen,
  onDiscard,
}: {
  readonly item: MailDraftsViewItem;
  readonly color?: string;
  readonly showAccountColorBar: boolean;
  readonly isOffline: boolean;
  readonly horizontalPadding: number;
  readonly now?: Date;
  readonly onOpen: () => void;
  readonly onDiscard?: () => void;
}) {
  const { theme } = useTheme();
  const { colors, typography } = theme;
  const [translateX] = useState(() => new Animated.Value(0));
  const [trayVisible, setTrayVisible] = useState(false);
  const [armed, setArmed] = useState(false);
  const gestureRef = useRef<{
    startX: number;
    startY: number;
    baseOffset: number;
    lastDx: number;
    armed: boolean;
  } | null>(null);
  const openRef = useRef(false);

  const animateTo = useCallback(
    (target: number, onDone?: () => void) => {
      Animated.spring(translateX, {
        toValue: target,
        useNativeDriver: true,
        damping: 24,
        stiffness: 280,
        mass: 0.85,
        overshootClamping: true,
      }).start(({ finished }) => {
        if (finished) {
          onDone?.();
        }
      });
    },
    [translateX],
  );

  const triggerDiscard = useCallback(() => {
    openRef.current = false;
    setArmed(false);
    animateTo(0, () => setTrayVisible(false));
    if (!isOffline) {
      void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => undefined);
      onDiscard?.();
    }
  }, [animateTo, isOffline, onDiscard]);

  const handleTouchStart = useCallback((evt: GestureResponderEvent) => {
    const { pageX, pageY } = evt.nativeEvent;
    const baseOffset = openRef.current ? -84 : 0;
    gestureRef.current = { startX: pageX, startY: pageY, baseOffset, lastDx: baseOffset, armed: false };
  }, []);

  const handleMoveShouldSetResponder = useCallback(
    (evt: GestureResponderEvent) => {
      if (!onDiscard) {
        return false;
      }
      const s = gestureRef.current;
      if (!s || s.startX < 20) {
        return false;
      }
      const dx = evt.nativeEvent.pageX - s.startX;
      const dy = evt.nativeEvent.pageY - s.startY;
      return Math.abs(dx) > 10 && Math.abs(dx) > Math.abs(dy) * 1.4 && (dx < 0 || openRef.current);
    },
    [onDiscard],
  );

  const handleResponderMove = useCallback(
    (evt: GestureResponderEvent) => {
      const s = gestureRef.current;
      if (!s) {
        return;
      }
      const raw = s.baseOffset + (evt.nativeEvent.pageX - s.startX);
      let smoothed = raw;
      if (raw < -132) {
        smoothed = -132 + (raw + 132) * 0.45;
      }
      const clamped = Math.max(-210, Math.min(0, smoothed));
      s.lastDx = clamped;
      translateX.setValue(clamped);
      if (clamped < -4 && !trayVisible) {
        setTrayVisible(true);
      }
      const nextArmed = clamped <= -132;
      if (nextArmed !== s.armed) {
        s.armed = nextArmed;
        setArmed(nextArmed);
        if (nextArmed) {
          void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium).catch(() => undefined);
        }
      }
    },
    [translateX, trayVisible],
  );

  const handleResponderRelease = useCallback(
    (evt: GestureResponderEvent) => {
      const s = gestureRef.current;
      gestureRef.current = null;
      const dx = s ? s.baseOffset + (evt.nativeEvent.pageX - s.startX) : 0;
      const eff = s ? s.lastDx : dx;
      setArmed(false);
      if (dx <= -132 || eff <= -132) {
        triggerDiscard();
        return;
      }
      if (eff <= -36) {
        openRef.current = true;
        setTrayVisible(true);
        animateTo(-84);
        return;
      }
      openRef.current = false;
      animateTo(0, () => setTrayVisible(false));
    },
    [animateTo, triggerDiscard],
  );

  return (
    <View style={styles.draftSwipeContainer}>
      {trayVisible ? (
        <View
          testID={`email-draft-swipe-tray-${item.id}`}
          style={[styles.draftSwipeTray, { backgroundColor: colors.statusErr }]}
        >
          <Pressable
            testID={`email-draft-swipe-discard-${item.id}`}
            disabled={isOffline}
            onPress={triggerDiscard}
            accessibilityRole="button"
            accessibilityLabel={item.kind === 'draft' ? 'Discard draft' : 'Move draft to Trash'}
            style={[
              styles.draftSwipeAction,
              armed && styles.draftSwipeActionArmed,
              { opacity: isOffline ? 0.45 : 1 },
            ]}
          >
            <Trash2 size={16} color={colors.accentFg} strokeWidth={1.9} />
            <Text style={[typography.micro, { color: colors.accentFg, fontWeight: '600' }]}>
              {item.kind === 'draft' ? 'Discard' : 'Trash'}
            </Text>
          </Pressable>
        </View>
      ) : null}

      <Animated.View
        testID={`email-draft-swipe-foreground-${item.id}`}
        onTouchStart={handleTouchStart}
        onMoveShouldSetResponder={handleMoveShouldSetResponder}
        onResponderMove={handleResponderMove}
        onResponderRelease={handleResponderRelease}
        onResponderTerminate={() => {
          gestureRef.current = null;
          setArmed(false);
          openRef.current = false;
          animateTo(0, () => setTrayVisible(false));
        }}
        onResponderTerminationRequest={() => true}
        style={{ transform: [{ translateX }] }}
      >
        <Pressable
          testID={`email-draft-row-${item.id}`}
          onPress={() => {
            if (openRef.current) {
              openRef.current = false;
              animateTo(0, () => setTrayVisible(false));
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
      </Animated.View>
    </View>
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
  remoteImageAllowlist,
  instanceUrl,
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
  statusBanner,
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
  onApplyViewOverride,
  onOpenWaitingToSend,
  onCancelWaitingToSend,
  onEditWaitingToSend,
  onConfirmExpiredWaitingToSend,
  onConfirmCalendarWaitingToSend,
  onCompleteFollowUp,
  onCancelFollowUp,
  onOpenWebReconnect,
  onDismissStatusBanner,
}: EmailListPaneProps) {
  const { theme, colorScheme } = useTheme();
  const { colors, radii, shadows, spacing, surfaceMetrics, typography } = theme;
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
      onExecuteSwipeAction(item, action);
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

  const renderStandardRow = useCallback(
    (item: EmailListItem, isLast: boolean) => {
      const avatar = resolveRowAvatar({
        sender: item.from,
        messageId: item.latestMessageId,
        photos: senderPhotos,
        remoteImageAllowlist,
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
          showAccountColorBar={showAccountColorBar}
          accountColor={accountColorMap.get(item.accountId)}
          folderRole={folderRole}
          swipeLeftConfig={swipeLeftConfig}
          swipeRightConfig={swipeRightConfig}
          isOffline={isOffline}
          openSwipeSide={openSwipe?.rowId === item.id ? openSwipe.side : null}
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
      folderRole,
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
      remoteImageAllowlist,
      rowDensity,
      selectedIds,
      selectedItemId,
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

  const renderActiveList = () => {
    // 1. Local "Waiting to send" (Pending Changes) — visually distinct from server Outbox
    if (selection.kind === 'waiting_to_send') {
      return (
        <FlatList
          testID="email-waiting-to-send-list"
          data={waitingToSendItems}
          keyExtractor={(item) => item.recordId}
          refreshControl={typedRefreshControl}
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
    if (
      (selection.kind === 'unified' && selection.id === 'drafts') ||
      (selection.kind === 'folder' && folderRole === 'drafts')
    ) {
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
          keyExtractor={(item) => `${item.kind}:${item.id}`}
          refreshControl={typedRefreshControl}
          ListHeaderComponent={listHeaderBanners}
          ListEmptyComponent={renderEmptyState(
            'No drafts',
            'Unsent drafts across your accounts appear here.',
          )}
          renderItem={({ item }: ListRenderItemInfo<MailDraftsViewItem>) => (
            <SwipeableDraftRow
              item={item}
              color={accountColorMap.get(item.account_id)}
              showAccountColorBar={showAccountColorBar}
              isOffline={isOffline}
              horizontalPadding={surfaceMetrics.contentPaddingHorizontal}
              now={now}
              onOpen={() => onOpenDraft?.(item.id, item.account_id)}
              onDiscard={onDiscardDraftItem ? () => onDiscardDraftItem(item) : undefined}
            />
          )}
        />
      );
    }

    // 6. Standard chronological mail list (SectionList with Pinned + collapsible date buckets)
    if (groupChronologically) {
      return (
        <SectionList<EmailListItem, EmailListSection>
          testID="email-section-list"
          sections={sections}
          keyExtractor={(item) => item.id}
          renderItem={renderChronologicalItem}
          renderSectionHeader={renderSectionHeader}
          stickySectionHeadersEnabled={false}
          refreshControl={typedRefreshControl}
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
          removeClippedSubviews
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
        keyExtractor={(item) => item.id}
        renderItem={({ item, index }) => renderStandardRow(item, index === items.length - 1)}
        refreshControl={typedRefreshControl}
        ListHeaderComponent={listHeaderBanners}
        ListFooterComponent={listFooter}
        ListEmptyComponent={renderEmptyState(
          'No messages here',
          'Everything in this mailbox is clear.',
        )}
        onEndReached={hasMore ? onLoadMore : undefined}
        onEndReachedThreshold={0.4}
        removeClippedSubviews
        initialNumToRender={16}
        maxToRenderPerBatch={12}
        windowSize={9}
      />
    );
  };

  return (
    <View testID="email-list-pane" style={styles.root}>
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
        />
      ) : null}

      <View style={styles.listBody}>{renderActiveList()}</View>

      {statusBanner ? (
        <View
          testID="email-status-banner"
          accessibilityRole="alert"
          style={[
            styles.statusToast,
            {
              backgroundColor: colors.bgElevated,
              borderColor: colors.borderStrong,
              borderRadius: radii.sm,
              margin: spacing.md,
            },
            shadowTokenToStyle(shadows.shadowOverlay),
          ]}
        >
          <Text
            numberOfLines={2}
            style={[typography.caption, { color: colors.textPrimary, flex: 1 }]}
          >
            {statusBanner}
          </Text>
          {onDismissStatusBanner ? (
            <Pressable
              testID="email-status-banner-dismiss"
              onPress={onDismissStatusBanner}
              hitSlop={8}
              accessibilityRole="button"
              accessibilityLabel="Dismiss notice"
            >
              <X size={15} color={colors.textMuted} />
            </Pressable>
          ) : null}
        </View>
      ) : null}

      {/* Snooze preset picker modal */}
      <Modal
        visible={snoozeModalTarget !== null}
        transparent
        animationType="fade"
        onRequestClose={() => setSnoozeModalTarget(null)}
      >
        <Pressable
          testID="email-snooze-backdrop"
          onPress={() => setSnoozeModalTarget(null)}
          style={[styles.modalBackdrop, { backgroundColor: colors.overlayScrim }]}
        >
          <View
            testID="email-snooze-modal"
            style={[
              styles.modalCard,
              {
                backgroundColor: colors.bgElevated,
                borderColor: colors.borderHairline,
                borderRadius: radii.md,
              },
              shadowTokenToStyle(shadows.shadowOverlay),
            ]}
          >
            <Text style={[typography.bodyMedium, styles.modalTitle, { color: colors.textPrimary }]}>
              Snooze until
            </Text>
            {snoozePresets.map((preset) => (
              <Pressable
                key={preset.id}
                testID={`email-snooze-preset-${preset.id}`}
                onPress={() => {
                  const target = snoozeModalTarget;
                  setSnoozeModalTarget(null);
                  if (!target) {
                    return;
                  }
                  onBulkAction('snooze', {
                    wakeAt: preset.wakeAt,
                    ...(target.kind === 'single' ? { targetItem: target.item } : {}),
                  });
                }}
                accessibilityRole="button"
                style={({ pressed }) => [
                  styles.modalRow,
                  pressed && { backgroundColor: colors.bgHover },
                ]}
              >
                <Clock size={16} color={colors.accentText} strokeWidth={1.85} />
                <View style={styles.modalRowCopy}>
                  <Text style={[typography.body, { color: colors.textPrimary }]}>
                    {preset.label}
                  </Text>
                  <Text style={[typography.micro, { color: colors.textMuted }]}>
                    {preset.subtitle}
                  </Text>
                </View>
              </Pressable>
            ))}
          </View>
        </Pressable>
      </Modal>

      {/* Move to folder picker modal */}
      <Modal
        visible={moveModalTarget !== null}
        transparent
        animationType="fade"
        onRequestClose={() => setMoveModalTarget(null)}
      >
        <Pressable
          testID="email-move-backdrop"
          onPress={() => setMoveModalTarget(null)}
          style={[styles.modalBackdrop, { backgroundColor: colors.overlayScrim }]}
        >
          <View
            testID="email-move-modal"
            style={[
              styles.modalCard,
              {
                backgroundColor: colors.bgElevated,
                borderColor: colors.borderHairline,
                borderRadius: radii.md,
              },
              shadowTokenToStyle(shadows.shadowOverlay),
            ]}
          >
            <Text style={[typography.bodyMedium, styles.modalTitle, { color: colors.textPrimary }]}>
              Move to folder
            </Text>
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
          </View>
        </Pressable>
      </Modal>

      {/* Mail Views manual override picker (excludes VIP, which is sender-managed) */}
      <Modal
        visible={viewsModalOpen}
        transparent
        animationType="fade"
        onRequestClose={() => setViewsModalOpen(false)}
      >
        <Pressable
          testID="email-views-picker-backdrop"
          onPress={() => setViewsModalOpen(false)}
          style={[styles.modalBackdrop, { backgroundColor: colors.overlayScrim }]}
        >
          <View
            testID="email-views-picker-modal"
            style={[
              styles.modalCard,
              {
                backgroundColor: colors.bgElevated,
                borderColor: colors.borderHairline,
                borderRadius: radii.md,
              },
              shadowTokenToStyle(shadows.shadowOverlay),
            ]}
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
          </View>
        </Pressable>
      </Modal>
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
  draftSwipeContainer: {
    position: 'relative',
    overflow: 'hidden',
  },
  draftSwipeTray: {
    position: 'absolute',
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
    flexDirection: 'row',
    justifyContent: 'flex-end',
    alignItems: 'stretch',
  },
  draftSwipeAction: {
    width: 84,
    alignItems: 'center',
    justifyContent: 'center',
    gap: 4,
    paddingHorizontal: 8,
  },
  draftSwipeActionArmed: {
    flex: 1,
    flexDirection: 'row',
    justifyContent: 'flex-end',
    paddingHorizontal: 22,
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
  statusToast: {
    position: 'absolute',
    left: 0,
    right: 0,
    bottom: 0,
    borderWidth: 1,
    paddingHorizontal: 12,
    paddingVertical: 10,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  modalBackdrop: {
    flex: 1,
    justifyContent: 'center',
    alignItems: 'center',
    padding: 24,
  },
  modalCard: {
    width: '100%',
    maxWidth: 340,
    borderWidth: 1,
    paddingVertical: 8,
    overflow: 'hidden',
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
