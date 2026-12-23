import * as Haptics from 'expo-haptics';
import {
  Archive,
  ArchiveRestore,
  Check,
  Clock,
  FileEdit,
  FolderInput,
  Mail,
  MailOpen,
  Paperclip,
  Pin,
  ShieldCheck,
  ShieldAlert,
  Star,
  Trash2,
} from 'lucide-react-native';
import React, { memo, useCallback, useMemo } from 'react';
import {
  Pressable,
  StyleSheet,
  Text,
  View,
} from 'react-native';

import {
  PersonAvatar,
  SurfaceRow,
  SwipeableRow,
  SWIPE_DEFAULT_ACTION_WIDTH,
  type SwipeableRowAction,
} from '@/surfaces';
import { useTheme } from '@/theme';

import type { MailSwipeAction } from '../settings/mail-settings-service';
import type { MailRowDensity } from './mail-preferences';
import {
  doesTriageActionRemoveFromSelection,
  formatEmailTimestamp,
  resolveConfiguredSwipeAction,
  resolveSecondarySwipeActions,
  type EmailListItem,
  type MailAddress,
  type MailSelection,
  type MailTriageActionKind,
  type ResolvedRowAvatar,
  type ResolvedSwipeAction,
} from './mail-queries';

export interface EmailRowProps {
  readonly item: EmailListItem;
  readonly selected: boolean;
  readonly checked: boolean;
  readonly selectionMode: boolean;
  readonly isLast: boolean;
  readonly rowDensity: MailRowDensity;
  readonly showAvatar: boolean;
  readonly avatar: ResolvedRowAvatar;
  /** Resolved correspondent driving avatar initials/accessibility (external sender on grouped threads). */
  readonly avatarSender?: MailAddress | null;
  readonly instanceUrl?: string | null;
  readonly getAccessToken?: () => Promise<string | null>;
  readonly fetchImpl?: typeof fetch;
  readonly showAccountColorBar: boolean;
  readonly accountColor?: string;
  readonly selection?: MailSelection;
  readonly folderRole?: string;
  readonly swipeLeftConfig: MailSwipeAction;
  readonly swipeRightConfig: MailSwipeAction;
  readonly isOffline?: boolean;
  readonly openSwipeSide: 'left' | 'right' | null;
  /** Identity/version key passed to `SwipeableRow.resetKey` so Undo/failure restores collapse cleanly. */
  readonly resetKey?: string | number;
  readonly onOpenSwipeChange: (rowId: string, side: 'left' | 'right' | null) => void;
  readonly onPress: (item: EmailListItem) => void;
  readonly onLongPress: (item: EmailListItem) => void;
  readonly onToggleCheck: (item: EmailListItem) => void;
  readonly onOpenDraft?: (item: EmailListItem) => void;
  readonly onExecuteSwipeAction: (
    item: EmailListItem,
    action: ResolvedSwipeAction,
  ) => void | boolean | Promise<void | boolean>;
  readonly now?: Date;
}

function swipeKindForAction(
  action: ResolvedSwipeAction,
  selection?: MailSelection,
  folderRole?: string,
): 'removing' | 'in-place' {
  if (action.requiresPicker || action.actionKind === 'delete') {
    return 'in-place';
  }
  return doesTriageActionRemoveFromSelection(action.actionKind, selection, folderRole)
    ? 'removing'
    : 'in-place';
}

function renderSwipeActionIcon(actionKind: MailTriageActionKind, color: string) {
  const size = 16;
  const strokeWidth = 1.9;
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

function formatSenderHeadline(item: EmailListItem): string {
  if (item.mode === 'grouped' && item.participants.length > 1) {
    const names = item.participants.slice(0, 3).map((p) => p.name?.trim() || p.address);
    return names.join(', ');
  }
  return item.from?.name?.trim() || item.from?.address || '(Unknown sender)';
}

function areAvatarsEqual(a: ResolvedRowAvatar, b: ResolvedRowAvatar): boolean {
  if (a === b) {
    return true;
  }
  if (a.kind !== b.kind) {
    return false;
  }
  if (a.kind === 'initials' && b.kind === 'initials') {
    return (
      a.initials === b.initials &&
      a.backgroundColor === b.backgroundColor &&
      a.textColor === b.textColor
    );
  }
  if ((a.kind === 'contact' && b.kind === 'contact') || (a.kind === 'bimi' && b.kind === 'bimi')) {
    return a.url === b.url;
  }
  return false;
}

function areMailAddressesEqual(
  a?: MailAddress | null,
  b?: MailAddress | null,
): boolean {
  if (a === b) {
    return true;
  }
  if (!a || !b) {
    return false;
  }
  return a.address === b.address && a.name === b.name;
}

function areSelectionsEqual(a?: MailSelection, b?: MailSelection): boolean {
  if (a === b) {
    return true;
  }
  if (!a || !b || a.kind !== b.kind) {
    return false;
  }
  if ('id' in a && 'id' in b) {
    return a.id === b.id;
  }
  return true;
}

function areEmailRowPropsEqual(prev: EmailRowProps, next: EmailRowProps): boolean {
  return (
    prev.item === next.item &&
    prev.selected === next.selected &&
    prev.checked === next.checked &&
    prev.selectionMode === next.selectionMode &&
    prev.isLast === next.isLast &&
    prev.rowDensity === next.rowDensity &&
    prev.showAvatar === next.showAvatar &&
    areAvatarsEqual(prev.avatar, next.avatar) &&
    areMailAddressesEqual(prev.avatarSender, next.avatarSender) &&
    prev.instanceUrl === next.instanceUrl &&
    prev.getAccessToken === next.getAccessToken &&
    prev.fetchImpl === next.fetchImpl &&
    prev.showAccountColorBar === next.showAccountColorBar &&
    prev.accountColor === next.accountColor &&
    areSelectionsEqual(prev.selection, next.selection) &&
    prev.folderRole === next.folderRole &&
    prev.swipeLeftConfig === next.swipeLeftConfig &&
    prev.swipeRightConfig === next.swipeRightConfig &&
    prev.isOffline === next.isOffline &&
    prev.openSwipeSide === next.openSwipeSide &&
    prev.resetKey === next.resetKey &&
    prev.onOpenSwipeChange === next.onOpenSwipeChange &&
    prev.onPress === next.onPress &&
    prev.onLongPress === next.onLongPress &&
    prev.onToggleCheck === next.onToggleCheck &&
    prev.onOpenDraft === next.onOpenDraft &&
    prev.onExecuteSwipeAction === next.onExecuteSwipeAction &&
    prev.now === next.now
  );
}

/**
 * High-performance memoized virtualized Email list row:
 * - Zero per-row `PanResponder` or RN `Animated.Value` allocations — swipes run on the
 *   UI thread via the shared `SwipeableRow` primitive (RNGH `Gesture.Pan` + Reanimated).
 * - Honors local `rowDensity` (`compact` | `comfortable`) and `showAvatar` (#1090).
 * - Avatar priority: Contact photo -> verified BIMI logo -> deterministic colored initials.
 * - 3px left-edge account color bar in multi-account views.
 * - Configurable two-sided horizontal swipes + contextual deduplicated secondary reveals +
 *   ~20pt outer left bezel reserved natively for `AppDrawer`.
 */
export const EmailRow = memo(function EmailRow({
  item,
  selected,
  checked,
  selectionMode,
  isLast,
  rowDensity,
  showAvatar,
  avatar,
  avatarSender,
  instanceUrl,
  getAccessToken,
  fetchImpl,
  showAccountColorBar,
  accountColor,
  selection,
  folderRole,
  swipeLeftConfig,
  swipeRightConfig,
  isOffline = false,
  openSwipeSide,
  resetKey,
  onOpenSwipeChange,
  onPress,
  onLongPress,
  onToggleCheck,
  onOpenDraft,
  onExecuteSwipeAction,
  now,
}: EmailRowProps) {
  const { theme } = useTheme();
  const { colors, radii, spacing, surfaceMetrics, typography } = theme;

  const leftPrimary = useMemo(
    () => resolveConfiguredSwipeAction(swipeLeftConfig, item, folderRole),
    [swipeLeftConfig, item, folderRole],
  );
  const rightPrimary = useMemo(
    () => resolveConfiguredSwipeAction(swipeRightConfig, item, folderRole),
    [swipeRightConfig, item, folderRole],
  );
  const leftSecondaries = useMemo(
    () => resolveSecondarySwipeActions('left', leftPrimary, rightPrimary, item, folderRole),
    [leftPrimary, rightPrimary, item, folderRole],
  );
  const rightSecondaries = useMemo(
    () => resolveSecondarySwipeActions('right', rightPrimary, leftPrimary, item, folderRole),
    [rightPrimary, leftPrimary, item, folderRole],
  );

  const leftActions = useMemo<readonly ResolvedSwipeAction[]>(
    () => (leftPrimary ? [leftPrimary, ...leftSecondaries] : []),
    [leftPrimary, leftSecondaries],
  );
  const rightActions = useMemo<readonly ResolvedSwipeAction[]>(
    () => (rightPrimary ? [rightPrimary, ...rightSecondaries] : []),
    [rightPrimary, rightSecondaries],
  );

  const isCompact = rowDensity === 'compact';
  const isCard = surfaceMetrics.itemUsesCard;
  const senderLabel = formatSenderHeadline(item);
  const timeLabel = formatEmailTimestamp(item.sortAt || item.receivedAt, now);

  const triggerAction = useCallback(
    (action: ResolvedSwipeAction) => {
      onOpenSwipeChange(item.id, null);
      if (action.onlineOnly && isOffline) {
        return;
      }
      void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => undefined);
      onExecuteSwipeAction(item, action);
    },
    [isOffline, item, onExecuteSwipeAction, onOpenSwipeChange],
  );

  const handleOpenSideChange = useCallback(
    (side: 'left' | 'right' | null) => {
      onOpenSwipeChange(item.id, side);
    },
    [item.id, onOpenSwipeChange],
  );

  const swipeLeftActions = useMemo<readonly SwipeableRowAction[]>(
    () =>
      leftActions.map((action) => {
        const disabled = action.onlineOnly && isOffline;
        return {
          key: action.actionKind,
          label: action.label,
          shortLabel: action.shortLabel,
          tone: action.tone,
          kind: disabled ? 'in-place' : swipeKindForAction(action, selection, folderRole),
          disabled,
          accessibilityLabel: disabled
            ? `${action.label} (online only)`
            : `${action.label}: ${item.subject}`,
          testID: `email-swipe-action-${item.id}-${action.actionKind}`,
          commitTestID: `email-swipe-commit-${item.id}-${action.actionKind}`,
          icon: (fg) => renderSwipeActionIcon(action.actionKind, fg),
          onPress: () => onExecuteSwipeAction(item, action),
        };
      }),
    [folderRole, isOffline, item, leftActions, onExecuteSwipeAction, selection],
  );

  const swipeRightActions = useMemo<readonly SwipeableRowAction[]>(
    () =>
      rightActions.map((action) => {
        const disabled = action.onlineOnly && isOffline;
        return {
          key: action.actionKind,
          label: action.label,
          shortLabel: action.shortLabel,
          tone: action.tone,
          kind: disabled ? 'in-place' : swipeKindForAction(action, selection, folderRole),
          disabled,
          accessibilityLabel: disabled
            ? `${action.label} (online only)`
            : `${action.label}: ${item.subject}`,
          testID: `email-swipe-action-${item.id}-${action.actionKind}`,
          commitTestID: `email-swipe-commit-${item.id}-${action.actionKind}`,
          icon: (fg) => renderSwipeActionIcon(action.actionKind, fg),
          onPress: () => onExecuteSwipeAction(item, action),
        };
      }),
    [folderRole, isOffline, item, onExecuteSwipeAction, rightActions, selection],
  );

  const renderAvatarOrCheckbox = () => {
    if (!showAvatar && !selectionMode && !checked) {
      return null;
    }

    if (checked) {
      return (
        <Pressable
          testID={`email-checkbox-${item.id}`}
          onPress={(event) => {
            event?.stopPropagation?.();
            onToggleCheck(item);
          }}
          accessibilityRole="checkbox"
          accessibilityLabel={`Deselect ${item.subject}`}
          accessibilityState={{ checked: true }}
          style={[
            styles.avatarBase,
            isCompact ? styles.avatarCompact : styles.avatarComfortable,
            { backgroundColor: colors.accent, borderColor: colors.accent },
          ]}
        >
          <Check size={16} color={colors.accentFg} strokeWidth={2.5} />
        </Pressable>
      );
    }

    if (!showAvatar) {
      return (
        <Pressable
          testID={`email-checkbox-${item.id}`}
          onPress={(event) => {
            event?.stopPropagation?.();
            onToggleCheck(item);
          }}
          accessibilityRole="checkbox"
          accessibilityLabel={`Select ${item.subject}`}
          accessibilityState={{ checked: false }}
          style={[
            styles.checkboxBox,
            {
              borderColor: colors.borderStrong,
              borderRadius: radii.xs,
              backgroundColor: colors.bgCanvas,
            },
          ]}
        />
      );
    }

    const avatarSize = isCompact ? 30 : 36;
    const photoUrl =
      avatar.kind === 'contact' || avatar.kind === 'bimi' ? avatar.url : null;
    const photoSource = avatar.kind === 'bimi' ? 'bimi' : 'contact';
    const effectiveAvatarSender = avatarSender !== undefined ? avatarSender : item.from;
    const avatarDisplayName =
      effectiveAvatarSender?.name?.trim() || effectiveAvatarSender?.address || senderLabel;

    return (
      <Pressable
        testID={`email-avatar-${item.id}`}
        onPress={(event) => {
          event?.stopPropagation?.();
          onToggleCheck(item);
        }}
        accessibilityRole="checkbox"
        accessibilityLabel={`Select ${senderLabel}`}
        accessibilityState={{ checked: false }}
        style={styles.avatarPress}
      >
        <PersonAvatar
          name={effectiveAvatarSender?.name || avatarDisplayName}
          email={effectiveAvatarSender?.address}
          initials={avatar.kind === 'initials' ? avatar.initials : undefined}
          photoUrl={photoUrl}
          photoSource={photoSource}
          instanceUrl={instanceUrl}
          getAccessToken={getAccessToken}
          fetchImpl={fetchImpl}
          size={avatarSize}
          imageTestID={`email-avatar-image-${item.id}`}
          initialsTestID={`email-avatar-initials-${item.id}`}
          accessibilityLabel={
            avatar.kind === 'bimi'
              ? `Verified BIMI logo for ${avatarDisplayName}`
              : `Contact photo for ${avatarDisplayName}`
          }
        />
      </Pressable>
    );
  };

  const outerCardStyle = useMemo(
    () =>
      isCard
        ? {
            marginHorizontal: spacing.md,
            marginBottom: isLast ? 0 : surfaceMetrics.itemGap,
            borderRadius: surfaceMetrics.itemRadius,
            overflow: 'hidden' as const,
          }
        : undefined,
    [isCard, isLast, spacing.md, surfaceMetrics.itemGap, surfaceMetrics.itemRadius],
  );

  const foregroundStyle = useMemo(
    () => ({ backgroundColor: colors.bgCanvas }),
    [colors.bgCanvas],
  );

  return (
    <SwipeableRow
      testID={`email-swipe-container-${item.id}`}
      trayTestID={`email-swipe-tray-${item.id}`}
      foregroundTestID={`email-swipe-foreground-${item.id}`}
      panTestID={`email-swipe-pan-${item.id}`}
      leftActions={swipeLeftActions}
      rightActions={swipeRightActions}
      actionWidth={SWIPE_DEFAULT_ACTION_WIDTH}
      openSide={openSwipeSide}
      onOpenSideChange={handleOpenSideChange}
      enabled={!selectionMode}
      resetKey={resetKey ?? item.id}
      containerStyle={outerCardStyle}
      foregroundStyle={foregroundStyle}
    >
        {showAccountColorBar && accountColor ? (
          <View
            testID={`email-account-color-bar-${item.id}`}
            pointerEvents="none"
            style={[styles.accountColorBar, { backgroundColor: accountColor }]}
          />
        ) : null}

        <SurfaceRow
          testID={`email-row-${item.id}`}
          selected={selected || checked}
          isLast={isLast}
          accessibilityLabel={`${item.isRead ? '' : 'Unread, '}${senderLabel}: ${item.subject}`}
          onPress={() => {
            if (openSwipeSide !== null) {
              onOpenSwipeChange(item.id, null);
              return;
            }
            if (selectionMode) {
              onToggleCheck(item);
              return;
            }
            onPress(item);
          }}
          onLongPress={() => {
            void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium).catch(() => undefined);
            onLongPress(item);
          }}
          style={[
            isCard && styles.cardInsideSwipe,
            isCompact ? styles.compactRowPadding : styles.comfortableRowPadding,
            showAccountColorBar && accountColor ? styles.rowWithColorBarPadding : null,
          ]}
        >
          <View style={styles.rowLayout}>
            {renderAvatarOrCheckbox()}

            <View style={styles.contentColumn}>
              {/* Top line: unread dot, pin, sender, thread count, attachment, time */}
              <View style={styles.topLine}>
                <View style={styles.senderCluster}>
                  {!item.isRead ? (
                    <View
                      testID={`email-unread-dot-${item.id}`}
                      style={[styles.unreadDot, { backgroundColor: colors.accent }]}
                    />
                  ) : null}
                  {item.isPinned ? (
                    <Pin
                      testID={`email-pin-icon-${item.id}`}
                      size={11}
                      color={colors.accentText}
                      strokeWidth={2.2}
                    />
                  ) : null}
                  <Text
                    numberOfLines={1}
                    style={[
                      item.isRead ? typography.bodyMedium : typography.bodySemibold,
                      styles.senderText,
                      { color: colors.textPrimary },
                    ]}
                  >
                    {senderLabel}
                  </Text>
                  {item.mode === 'grouped' && item.messageCount > 1 ? (
                    <View
                      testID={`email-count-pill-${item.id}`}
                      style={[
                        styles.countPill,
                        { backgroundColor: colors.badgeBg, borderRadius: radii.xs },
                      ]}
                    >
                      <Text
                        style={[
                          typography.monoSmall,
                          styles.tabular,
                          { color: colors.badgeText },
                        ]}
                      >
                        {item.messageCount}
                      </Text>
                    </View>
                  ) : null}
                </View>

                <View style={styles.metaRight}>
                  {item.hasAttachments ? (
                    <Paperclip
                      testID={`email-attachment-icon-${item.id}`}
                      size={12}
                      color={colors.textMuted}
                      strokeWidth={2}
                    />
                  ) : null}
                  <Text
                    style={[
                      typography.monoSmall,
                      styles.tabular,
                      { color: item.isRead ? colors.textMuted : colors.accentText },
                    ]}
                  >
                    {timeLabel}
                  </Text>
                </View>
              </View>

              {/* Subject + Star button */}
              <View style={styles.subjectLine}>
                <Text
                  numberOfLines={1}
                  style={[
                    item.isRead ? typography.body : typography.bodyMedium,
                    styles.subjectText,
                    { color: colors.textPrimary },
                  ]}
                >
                  {item.subject}
                </Text>
                <Pressable
                  testID={`email-star-button-${item.id}`}
                  onPress={(event) => {
                    event?.stopPropagation?.();
                    triggerAction({
                      actionKind: item.isFlagged ? 'unstar' : 'star',
                      label: item.isFlagged ? 'Unstar' : 'Star',
                      shortLabel: item.isFlagged ? 'Unstar' : 'Star',
                      tone: 'warn',
                      onlineOnly: false,
                    });
                  }}
                  hitSlop={10}
                  accessibilityRole="button"
                  accessibilityLabel={
                    item.isFlagged ? `Unstar ${item.subject}` : `Star ${item.subject}`
                  }
                  accessibilityState={{ selected: item.isFlagged }}
                  style={styles.starButton}
                >
                  <Star
                    size={15}
                    color={item.isFlagged ? colors.statusWarn : colors.textMuted}
                    fill={item.isFlagged ? colors.statusWarn : 'transparent'}
                    strokeWidth={1.85}
                  />
                </Pressable>
              </View>

              {/* Snippet */}
              {item.snippet ? (
                <Text
                  numberOfLines={isCompact ? 1 : 2}
                  style={[typography.secondary, styles.snippet, { color: colors.textSecondary }]}
                >
                  {item.snippet}
                </Text>
              ) : null}

              {/* ThreadDraftCard surfaced in grouped mode when a draft is linked to the conversation */}
              {item.hasDraft ? (
                <Pressable
                  testID={`email-thread-draft-card-${item.id}`}
                  onPress={(event) => {
                    event?.stopPropagation?.();
                    onOpenDraft?.(item);
                  }}
                  accessibilityRole="button"
                  accessibilityLabel={`Open draft for ${item.subject}`}
                  style={({ pressed }) => [
                    styles.draftCard,
                    {
                      backgroundColor: pressed ? colors.bgHover : colors.bgSubtle,
                      borderColor: colors.borderHairline,
                      borderRadius: radii.xs,
                    },
                  ]}
                >
                  <FileEdit size={12} color={colors.statusErr} strokeWidth={2} />
                  <Text style={[typography.caption, { color: colors.statusErr, fontWeight: '600' }]}>
                    {item.draftCount > 1 ? `Drafts (${item.draftCount})` : 'Draft'}
                  </Text>
                  <Text
                    numberOfLines={1}
                    style={[typography.caption, styles.draftSnippet, { color: colors.textSecondary }]}
                  >
                    {item.draftSnippet || 'Continue editing draft'}
                  </Text>
                </Pressable>
              ) : null}
            </View>
          </View>
        </SurfaceRow>
    </SwipeableRow>
  );
}, areEmailRowPropsEqual);

const styles = StyleSheet.create({
  accountColorBar: {
    position: 'absolute',
    left: 0,
    top: 0,
    bottom: 0,
    width: 3,
    zIndex: 2,
  },
  cardInsideSwipe: {
    marginHorizontal: 0,
    marginBottom: 0,
  },
  compactRowPadding: {
    paddingVertical: 7,
  },
  comfortableRowPadding: {
    paddingVertical: 11,
  },
  rowWithColorBarPadding: {
    paddingLeft: 14,
  },
  rowLayout: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 10,
  },
  avatarPress: {
    flexShrink: 0,
    marginTop: 2,
  },
  avatarBase: {
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center',
    overflow: 'hidden',
    flexShrink: 0,
    marginTop: 2,
  },
  avatarCompact: {
    width: 30,
    height: 30,
    borderRadius: 15,
  },
  avatarComfortable: {
    width: 36,
    height: 36,
    borderRadius: 18,
  },
  checkboxBox: {
    width: 22,
    height: 22,
    borderWidth: 1.5,
    marginTop: 4,
    flexShrink: 0,
  },
  contentColumn: {
    flex: 1,
    minWidth: 0,
  },
  topLine: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
  },
  senderCluster: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    minWidth: 0,
  },
  unreadDot: {
    width: 7,
    height: 7,
    borderRadius: 999,
    flexShrink: 0,
  },
  senderText: {
    flexShrink: 1,
  },
  countPill: {
    paddingHorizontal: 5,
    paddingVertical: 1,
    flexShrink: 0,
  },
  metaRight: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    flexShrink: 0,
  },
  tabular: {
    fontVariant: ['tabular-nums'],
  },
  subjectLine: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
    marginTop: 2,
  },
  subjectText: {
    flex: 1,
  },
  starButton: {
    width: 24,
    height: 24,
    alignItems: 'center',
    justifyContent: 'center',
    flexShrink: 0,
  },
  snippet: {
    marginTop: 2,
  },
  draftCard: {
    marginTop: 6,
    paddingHorizontal: 8,
    paddingVertical: 5,
    borderWidth: 1,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  draftSnippet: {
    flex: 1,
    minWidth: 0,
  },
});
