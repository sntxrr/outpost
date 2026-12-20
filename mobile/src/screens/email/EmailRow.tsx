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
import React, { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Animated,
  Pressable,
  StyleSheet,
  Text,
  View,
  type GestureResponderEvent,
} from 'react-native';

import { AuthorizedImage } from '@/core';
import { SurfaceRow } from '@/surfaces';
import { useTheme } from '@/theme';

import type { MailSwipeAction } from '../settings/mail-settings-service';
import type { MailRowDensity } from './mail-preferences';
import {
  formatEmailTimestamp,
  resolveConfiguredSwipeAction,
  resolveSecondarySwipeActions,
  shouldStartRowSwipe,
  type EmailListItem,
  type MailTriageActionKind,
  type ResolvedRowAvatar,
  type ResolvedSwipeAction,
} from './mail-queries';

const SWIPE_REVEAL_THRESHOLD = 36;
const SWIPE_COMMIT_THRESHOLD = 132;
const SWIPE_TRAY_ITEM_WIDTH = 68;
const SWIPE_MAX_OFFSET = 236;

export interface EmailRowProps {
  readonly item: EmailListItem;
  readonly selected: boolean;
  readonly checked: boolean;
  readonly selectionMode: boolean;
  readonly isLast: boolean;
  readonly rowDensity: MailRowDensity;
  readonly showAvatar: boolean;
  readonly avatar: ResolvedRowAvatar;
  readonly showAccountColorBar: boolean;
  readonly accountColor?: string;
  readonly folderRole?: string;
  readonly swipeLeftConfig: MailSwipeAction;
  readonly swipeRightConfig: MailSwipeAction;
  readonly isOffline?: boolean;
  readonly openSwipeSide: 'left' | 'right' | null;
  readonly onOpenSwipeChange: (rowId: string, side: 'left' | 'right' | null) => void;
  readonly onPress: (item: EmailListItem) => void;
  readonly onLongPress: (item: EmailListItem) => void;
  readonly onToggleCheck: (item: EmailListItem) => void;
  readonly onOpenDraft?: (item: EmailListItem) => void;
  readonly onExecuteSwipeAction: (item: EmailListItem, action: ResolvedSwipeAction) => void;
  readonly now?: Date;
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

/**
 * High-performance memoized virtualized Email list row:
 * - Zero per-row `PanResponder` or `Animated.Value` allocations (Android perf addendum #1082).
 * - Honors local `rowDensity` (`compact` | `comfortable`) and `showAvatar` (#1090).
 * - Avatar priority: Contact photo -> verified BIMI logo -> deterministic colored initials.
 * - 3px left-edge account color bar in multi-account views.
 * - Configurable two-sided horizontal swipes + contextual deduplicated secondary reveals +
 *   ~20pt outer left bezel reserved for `AppDrawer`.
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
  showAccountColorBar,
  accountColor,
  folderRole,
  swipeLeftConfig,
  swipeRightConfig,
  isOffline = false,
  openSwipeSide,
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

  const translateX = useRef(new Animated.Value(0)).current;
  const [activeSwipeSide, setActiveSwipeSide] = useState<'left' | 'right' | null>(openSwipeSide);
  const [commitArmedSide, setCommitArmedSide] = useState<'left' | 'right' | null>(null);
  const [imageFailedUrl, setImageFailedUrl] = useState<string | null>(null);
  const gestureRef = useRef<{
    startX: number;
    startY: number;
    baseOffset: number;
    lastDx: number;
    armedSide: 'left' | 'right' | null;
    side: 'left' | 'right' | null;
  } | null>(null);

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

  const animateTo = useCallback(
    (target: number, onComplete?: () => void) => {
      Animated.spring(translateX, {
        toValue: target,
        useNativeDriver: true,
        damping: 24,
        stiffness: 280,
        mass: 0.85,
        overshootClamping: true,
      }).start(({ finished }) => {
        if (finished) {
          onComplete?.();
        }
      });
    },
    [translateX],
  );

  // Keep native transform synced with external openSwipeSide changes (e.g. another row opened).
  useEffect(() => {
    if (gestureRef.current) {
      return;
    }
    const target =
      openSwipeSide === 'left'
        ? -(leftActions.length * SWIPE_TRAY_ITEM_WIDTH)
        : openSwipeSide === 'right'
          ? rightActions.length * SWIPE_TRAY_ITEM_WIDTH
          : 0;
    if (openSwipeSide !== null) {
      setActiveSwipeSide(openSwipeSide);
    }
    setCommitArmedSide(null);
    animateTo(target, () => {
      if (openSwipeSide === null && !gestureRef.current) {
        setActiveSwipeSide(null);
      }
    });
  }, [animateTo, leftActions.length, openSwipeSide, rightActions.length]);

  const triggerAction = useCallback(
    (action: ResolvedSwipeAction) => {
      setCommitArmedSide(null);
      onOpenSwipeChange(item.id, null);
      animateTo(0, () => {
        if (!gestureRef.current) {
          setActiveSwipeSide(null);
        }
      });
      if (action.onlineOnly && isOffline) {
        return;
      }
      void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => undefined);
      onExecuteSwipeAction(item, action);
    },
    [animateTo, isOffline, item, onExecuteSwipeAction, onOpenSwipeChange],
  );

  const handleTouchStart = useCallback(
    (evt: GestureResponderEvent) => {
      const { pageX, pageY } = evt.nativeEvent;
      const baseOffset =
        openSwipeSide === 'left'
          ? -(leftActions.length * SWIPE_TRAY_ITEM_WIDTH)
          : openSwipeSide === 'right'
            ? rightActions.length * SWIPE_TRAY_ITEM_WIDTH
            : 0;
      gestureRef.current = {
        startX: pageX,
        startY: pageY,
        baseOffset,
        lastDx: baseOffset,
        armedSide: null,
        side: openSwipeSide,
      };
    },
    [leftActions.length, openSwipeSide, rightActions.length],
  );

  const handleMoveShouldSetResponder = useCallback(
    (evt: GestureResponderEvent): boolean => {
      if (selectionMode) {
        return false;
      }
      const start = gestureRef.current;
      if (!start) {
        return false;
      }
      const dx = evt.nativeEvent.pageX - start.startX;
      const dy = evt.nativeEvent.pageY - start.startY;
      return shouldStartRowSwipe({
        startX: start.startX,
        dx,
        dy,
        hasLeftAction: leftActions.length > 0,
        hasRightAction: rightActions.length > 0,
      });
    },
    [leftActions.length, rightActions.length, selectionMode],
  );

  const handleResponderMove = useCallback(
    (evt: GestureResponderEvent) => {
      const start = gestureRef.current;
      if (!start) {
        return;
      }
      const raw = start.baseOffset + (evt.nativeEvent.pageX - start.startX);
      const minOffset = leftActions.length > 0 ? -SWIPE_MAX_OFFSET : 0;
      const maxOffset = rightActions.length > 0 ? SWIPE_MAX_OFFSET : 0;
      // Soft rubber-band resistance past the commit threshold for smooth physical feel
      let smoothed = raw;
      if (raw < -SWIPE_COMMIT_THRESHOLD && leftActions.length > 0) {
        const extra = raw + SWIPE_COMMIT_THRESHOLD;
        smoothed = -SWIPE_COMMIT_THRESHOLD + extra * 0.45;
      } else if (raw > SWIPE_COMMIT_THRESHOLD && rightActions.length > 0) {
        const extra = raw - SWIPE_COMMIT_THRESHOLD;
        smoothed = SWIPE_COMMIT_THRESHOLD + extra * 0.45;
      }
      const clamped = Math.max(minOffset, Math.min(maxOffset, smoothed));
      start.lastDx = clamped;
      translateX.setValue(clamped);

      const nextSide: 'left' | 'right' | null =
        clamped < -6 ? 'left' : clamped > 6 ? 'right' : null;
      if (nextSide !== start.side) {
        start.side = nextSide;
        setActiveSwipeSide(nextSide);
      }

      const nextArmed: 'left' | 'right' | null =
        clamped <= -SWIPE_COMMIT_THRESHOLD && leftPrimary
          ? 'left'
          : clamped >= SWIPE_COMMIT_THRESHOLD && rightPrimary
            ? 'right'
            : null;
      if (nextArmed !== start.armedSide) {
        start.armedSide = nextArmed;
        setCommitArmedSide(nextArmed);
        if (nextArmed !== null) {
          void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium).catch(() => undefined);
        }
      }
    },
    [leftActions.length, leftPrimary, rightActions.length, rightPrimary, translateX],
  );

  const handleResponderRelease = useCallback(
    (evt: GestureResponderEvent) => {
      const start = gestureRef.current;
      gestureRef.current = null;
      const dx = start ? start.baseOffset + (evt.nativeEvent.pageX - start.startX) : 0;
      const effectiveDx = start ? start.lastDx : dx;
      setCommitArmedSide(null);

      if ((dx <= -SWIPE_COMMIT_THRESHOLD || effectiveDx <= -SWIPE_COMMIT_THRESHOLD) && leftPrimary) {
        triggerAction(leftPrimary);
        return;
      }
      if ((dx >= SWIPE_COMMIT_THRESHOLD || effectiveDx >= SWIPE_COMMIT_THRESHOLD) && rightPrimary) {
        triggerAction(rightPrimary);
        return;
      }
      if (effectiveDx <= -SWIPE_REVEAL_THRESHOLD && leftActions.length > 0) {
        setActiveSwipeSide('left');
        onOpenSwipeChange(item.id, 'left');
        animateTo(-(leftActions.length * SWIPE_TRAY_ITEM_WIDTH));
        return;
      }
      if (effectiveDx >= SWIPE_REVEAL_THRESHOLD && rightActions.length > 0) {
        setActiveSwipeSide('right');
        onOpenSwipeChange(item.id, 'right');
        animateTo(rightActions.length * SWIPE_TRAY_ITEM_WIDTH);
        return;
      }
      onOpenSwipeChange(item.id, null);
      animateTo(0, () => {
        if (!gestureRef.current) {
          setActiveSwipeSide(null);
        }
      });
    },
    [
      animateTo,
      item.id,
      leftActions.length,
      leftPrimary,
      onOpenSwipeChange,
      rightActions.length,
      rightPrimary,
      triggerAction,
    ],
  );

  const handleResponderTerminate = useCallback(() => {
    gestureRef.current = null;
    setCommitArmedSide(null);
    const target =
      openSwipeSide === 'left'
        ? -(leftActions.length * SWIPE_TRAY_ITEM_WIDTH)
        : openSwipeSide === 'right'
          ? rightActions.length * SWIPE_TRAY_ITEM_WIDTH
          : 0;
    animateTo(target, () => {
      if (openSwipeSide === null && !gestureRef.current) {
        setActiveSwipeSide(null);
      }
    });
  }, [animateTo, leftActions.length, openSwipeSide, rightActions.length]);

  const showTrays = activeSwipeSide !== null;

  const getToneColors = (tone: ResolvedSwipeAction['tone']) => {
    switch (tone) {
      case 'danger':
        return { bg: colors.statusErr, fg: colors.accentFg };
      case 'warn':
        return { bg: colors.statusWarn, fg: colors.accentFg };
      case 'accent':
        return { bg: colors.accent, fg: colors.accentFg };
      default:
        return { bg: colors.bgSubtle, fg: colors.textPrimary };
    }
  };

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

    const canRenderImage =
      (avatar.kind === 'contact' || avatar.kind === 'bimi') &&
      Boolean(avatar.url) &&
      imageFailedUrl !== avatar.url;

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
        style={[
          styles.avatarBase,
          isCompact ? styles.avatarCompact : styles.avatarComfortable,
          avatar.kind === 'initials'
            ? {
                backgroundColor: avatar.backgroundColor,
                borderColor: colors.borderHairline,
              }
            : {
                backgroundColor: colors.bgSubtle,
                borderColor: colors.borderHairline,
              },
        ]}
      >
        {canRenderImage && (avatar.kind === 'contact' || avatar.kind === 'bimi') ? (
          <AuthorizedImage
            testID={`email-avatar-image-${item.id}`}
            uri={avatar.url}
            accessibilityLabel={
              avatar.kind === 'bimi'
                ? `Verified BIMI logo for ${senderLabel}`
                : `Contact photo for ${senderLabel}`
            }
            style={styles.avatarImage}
            onError={() => setImageFailedUrl(avatar.url)}
            fallback={
              <Text
                testID={`email-avatar-initials-${item.id}`}
                style={[
                  typography.caption,
                  styles.avatarInitials,
                  { color: colors.textPrimary },
                ]}
              >
                {senderLabel.slice(0, 1).toUpperCase()}
              </Text>
            }
          />
        ) : (
          <Text
            testID={`email-avatar-initials-${item.id}`}
            style={[
              typography.caption,
              styles.avatarInitials,
              {
                color:
                  avatar.kind === 'initials' ? avatar.textColor : colors.textPrimary,
              },
            ]}
          >
            {avatar.kind === 'initials' ? avatar.initials : senderLabel.slice(0, 1).toUpperCase()}
          </Text>
        )}
      </Pressable>
    );
  };

  const outerCardStyle = isCard
    ? {
        marginHorizontal: spacing.md,
        marginBottom: isLast ? 0 : surfaceMetrics.itemGap,
        borderRadius: surfaceMetrics.itemRadius,
        overflow: 'hidden' as const,
      }
    : undefined;

  return (
    <View testID={`email-swipe-container-${item.id}`} style={[styles.container, outerCardStyle]}>
      {showTrays ? (
        <View
          testID={`email-swipe-tray-${item.id}`}
          style={[
            styles.trayBackdrop,
            activeSwipeSide === 'left' ? styles.trayRightAligned : styles.trayLeftAligned,
          ]}
        >
          {commitArmedSide !== null ? (
            (() => {
              const primaryAction = commitArmedSide === 'left' ? leftPrimary : rightPrimary;
              if (!primaryAction) {
                return null;
              }
              const palette = getToneColors(primaryAction.tone);
              const disabled = primaryAction.onlineOnly && isOffline;
              return (
                <View
                  testID={`email-swipe-commit-${item.id}-${primaryAction.actionKind}`}
                  style={[
                    styles.trayCommitFill,
                    commitArmedSide === 'left'
                      ? styles.trayCommitRight
                      : styles.trayCommitLeft,
                    {
                      backgroundColor: palette.bg,
                      opacity: disabled ? 0.45 : 1,
                    },
                  ]}
                >
                  {renderSwipeActionIcon(primaryAction.actionKind, palette.fg)}
                  <Text
                    numberOfLines={1}
                    style={[typography.secondary, styles.trayCommitLabel, { color: palette.fg }]}
                  >
                    {primaryAction.label}
                  </Text>
                </View>
              );
            })()
          ) : (
            (activeSwipeSide === 'left' ? leftActions : rightActions).map((action) => {
              const palette = getToneColors(action.tone);
              const disabled = action.onlineOnly && isOffline;
              return (
                <Pressable
                  key={action.actionKind}
                  testID={`email-swipe-action-${item.id}-${action.actionKind}`}
                  disabled={disabled}
                  onPress={() => triggerAction(action)}
                  accessibilityRole="button"
                  accessibilityLabel={
                    disabled
                      ? `${action.label} (online only)`
                      : `${action.label}: ${item.subject}`
                  }
                  accessibilityState={{ disabled }}
                  style={[
                    styles.trayAction,
                    {
                      backgroundColor: palette.bg,
                      opacity: disabled ? 0.45 : 1,
                    },
                  ]}
                >
                  {renderSwipeActionIcon(action.actionKind, palette.fg)}
                  <Text
                    numberOfLines={1}
                    style={[typography.micro, styles.trayLabel, { color: palette.fg }]}
                  >
                    {action.shortLabel}
                  </Text>
                </Pressable>
              );
            })
          )}
        </View>
      ) : null}

      <Animated.View
        testID={`email-swipe-foreground-${item.id}`}
        onTouchStart={handleTouchStart}
        onMoveShouldSetResponder={handleMoveShouldSetResponder}
        onResponderMove={handleResponderMove}
        onResponderRelease={handleResponderRelease}
        onResponderTerminate={handleResponderTerminate}
        onResponderTerminationRequest={() => true}
        style={[
          styles.foreground,
          {
            backgroundColor: colors.bgCanvas,
            transform: [{ translateX }],
          },
        ]}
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
      </Animated.View>
    </View>
  );
});

const styles = StyleSheet.create({
  container: {
    position: 'relative',
    overflow: 'hidden',
  },
  foreground: {
    position: 'relative',
  },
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
  avatarImage: {
    width: '100%',
    height: '100%',
  },
  avatarInitials: {
    fontWeight: '600',
    letterSpacing: 0.2,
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
  trayBackdrop: {
    position: 'absolute',
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
    flexDirection: 'row',
    alignItems: 'stretch',
  },
  trayRightAligned: {
    justifyContent: 'flex-end',
  },
  trayLeftAligned: {
    justifyContent: 'flex-start',
  },
  trayAction: {
    width: SWIPE_TRAY_ITEM_WIDTH,
    alignItems: 'center',
    justifyContent: 'center',
    gap: 4,
    paddingHorizontal: 6,
  },
  trayCommitFill: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingHorizontal: 22,
  },
  trayCommitRight: {
    justifyContent: 'flex-end',
  },
  trayCommitLeft: {
    justifyContent: 'flex-start',
  },
  trayCommitLabel: {
    fontWeight: '600',
  },
  trayLabel: {
    fontWeight: '600',
    textAlign: 'center',
  },
});
