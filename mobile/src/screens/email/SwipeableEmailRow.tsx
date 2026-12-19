import * as Haptics from 'expo-haptics';
import {
  Archive,
  ArchiveRestore,
  Mail,
  MailOpen,
  Paperclip,
  Pin,
  Star,
} from 'lucide-react-native';
import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Animated,
  PanResponder,
  Pressable,
  StyleSheet,
  Text,
  View,
} from 'react-native';

import { SurfaceRow } from '@/surfaces';
import type { SyntheticMailThread } from '@/synthetic';
import { useTheme } from '@/theme';

import { getInitials } from './types';

const SWIPE_SNAP_WIDTH = 86;
const SWIPE_OPEN_THRESHOLD = 36;
const SWIPE_COMMIT_THRESHOLD = 104;
const SWIPE_MAX_OFFSET = 128;

export interface SwipeableEmailRowProps {
  readonly thread: SyntheticMailThread;
  readonly selected: boolean;
  readonly isLast: boolean;
  readonly showAvatar?: boolean;
  readonly isSwipeOpen: boolean;
  readonly onSwipeOpenChange: (open: boolean) => void;
  readonly onSelect: (threadId: string) => void;
  readonly onToggleStar: (threadId: string) => void;
  readonly onToggleRead: (threadId: string) => void;
  readonly onArchiveToggle: (threadId: string) => void;
}

/**
 * Tactile Email list row supporting:
 * - Real horizontal touch swipes via PanResponder + Animated (right = Read/Unread, left = Archive)
 * - Direct accessible quick actions (Star, Read/Unread, Archive) for pointer, TalkBack/VoiceOver, and tests
 * - Optional circular sender initials avatar tile
 * - Full differentiation across Inset & Cards, Inset & Flat, Flat Architectural, and single phone look
 */
export function SwipeableEmailRow({
  thread,
  selected,
  isLast,
  showAvatar = false,
  isSwipeOpen,
  onSwipeOpenChange,
  onSelect,
  onToggleStar,
  onToggleRead,
  onArchiveToggle,
}: SwipeableEmailRowProps) {
  const { theme, effectiveSurface } = useTheme();
  const { colors, radii, spacing, surfaceMetrics, typography } = theme;

  const [translateX] = useState(() => new Animated.Value(0));
  const [restingOffset, setRestingOffset] = useState(0);
  const isCard = surfaceMetrics.itemUsesCard;
  const isArchived = thread.folder === 'archive';

  const animateTo = useCallback(
    (toValue: number) => {
      setRestingOffset(toValue);
      Animated.spring(translateX, {
        toValue,
        useNativeDriver: true,
        bounciness: 0,
        speed: 24,
      }).start();
    },
    [translateX],
  );

  useEffect(() => {
    if (!isSwipeOpen && restingOffset !== 0) {
      Animated.spring(translateX, {
        toValue: 0,
        useNativeDriver: true,
        bounciness: 0,
        speed: 24,
      }).start();
    }
  }, [isSwipeOpen, restingOffset, translateX]);

  const effectiveRestingOffset = isSwipeOpen ? restingOffset : 0;

  const triggerReadAction = useCallback(() => {
    void Haptics.selectionAsync().catch(() => undefined);
    onToggleRead(thread.id);
    onSwipeOpenChange(false);
    animateTo(0);
  }, [animateTo, onSwipeOpenChange, onToggleRead, thread.id]);

  const triggerArchiveAction = useCallback(() => {
    void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => undefined);
    onArchiveToggle(thread.id);
    onSwipeOpenChange(false);
    animateTo(0);
  }, [animateTo, onArchiveToggle, onSwipeOpenChange, thread.id]);

  const panResponder = useMemo(
    () =>
      PanResponder.create({
        onMoveShouldSetPanResponder: (_evt, gesture) =>
          Math.abs(gesture.dx) > 12 && Math.abs(gesture.dx) > Math.abs(gesture.dy) * 1.4,
        onPanResponderTerminationRequest: () => false,
        onPanResponderMove: (_evt, gesture) => {
          const next = Math.max(
            -SWIPE_MAX_OFFSET,
            Math.min(SWIPE_MAX_OFFSET, effectiveRestingOffset + gesture.dx),
          );
          translateX.setValue(next);
        },
        onPanResponderRelease: (_evt, gesture) => {
          const finalOffset = effectiveRestingOffset + gesture.dx;

          if (finalOffset <= -SWIPE_COMMIT_THRESHOLD) {
            triggerArchiveAction();
            return;
          }
          if (finalOffset >= SWIPE_COMMIT_THRESHOLD) {
            triggerReadAction();
            return;
          }
          if (finalOffset <= -SWIPE_OPEN_THRESHOLD) {
            onSwipeOpenChange(true);
            animateTo(-SWIPE_SNAP_WIDTH);
            return;
          }
          if (finalOffset >= SWIPE_OPEN_THRESHOLD) {
            onSwipeOpenChange(true);
            animateTo(SWIPE_SNAP_WIDTH);
            return;
          }

          onSwipeOpenChange(false);
          animateTo(0);
        },
        onPanResponderTerminate: () => {
          onSwipeOpenChange(false);
          animateTo(0);
        },
      }),
    [
      animateTo,
      effectiveRestingOffset,
      onSwipeOpenChange,
      translateX,
      triggerArchiveAction,
      triggerReadAction,
    ],
  );

  const labelChipRadius = effectiveSurface === 'flat' ? radii.xs : radii.sm;
  const readActionLabel = thread.is_read ? 'Mark unread' : 'Mark read';
  const archiveActionLabel = isArchived ? 'Move to inbox' : 'Archive';

  // SurfaceRow manages card vs flat styling. When wrapped in a swipe container on `inset`,
  // we apply the card outer margin & clipping on the swipe shell so the revealed action trays
  // align crisply inside the rounded card boundaries.
  const outerContainerStyle = isCard
    ? {
        marginHorizontal: spacing.md,
        marginBottom: isLast ? 0 : surfaceMetrics.itemGap,
        borderRadius: surfaceMetrics.itemRadius,
        overflow: 'hidden' as const,
      }
    : undefined;

  const rowBackgroundOverride =
    !selected && thread.has_draft
      ? { backgroundColor: colors.bgSubtle }
      : !selected && effectiveSurface === 'flat'
        ? { backgroundColor: colors.bgSidebar }
        : undefined;

  return (
    <View testID={`email-swipe-container-${thread.id}`} style={[styles.swipeContainer, outerContainerStyle]}>
      {/* Background swipe action trays revealed on horizontal gesture */}
      <View
        style={styles.actionsBackdrop}
        pointerEvents={isSwipeOpen ? 'box-none' : 'none'}
        accessibilityElementsHidden={!isSwipeOpen}
        importantForAccessibility={isSwipeOpen ? 'yes' : 'no-hide-descendants'}
      >
        <Pressable
          testID={`email-swipe-read-${thread.id}`}
          onPress={triggerReadAction}
          accessibilityRole="button"
          accessibilityLabel={`${readActionLabel}: ${thread.subject}`}
          style={[
            styles.swipeTray,
            styles.swipeTrayLeft,
            { backgroundColor: colors.accentSoft },
          ]}
        >
          {thread.is_read ? (
            <Mail size={16} color={colors.accentText} strokeWidth={1.9} />
          ) : (
            <MailOpen size={16} color={colors.accentText} strokeWidth={1.9} />
          )}
          <Text style={[typography.micro, { color: colors.accentText }]}>
            {thread.is_read ? 'Unread' : 'Read'}
          </Text>
        </Pressable>

        <Pressable
          testID={`email-swipe-archive-${thread.id}`}
          onPress={triggerArchiveAction}
          accessibilityRole="button"
          accessibilityLabel={`${archiveActionLabel}: ${thread.subject}`}
          style={[
            styles.swipeTray,
            styles.swipeTrayRight,
            { backgroundColor: colors.bgSubtle, borderLeftColor: colors.borderHairline },
          ]}
        >
          {isArchived ? (
            <ArchiveRestore size={16} color={colors.accentText} strokeWidth={1.9} />
          ) : (
            <Archive size={16} color={colors.statusWarn} strokeWidth={1.9} />
          )}
          <Text
            style={[
              typography.micro,
              { color: isArchived ? colors.accentText : colors.statusWarn },
            ]}
          >
            {isArchived ? 'Inbox' : 'Archive'}
          </Text>
        </Pressable>
      </View>

      {/* Foreground swipeable row — opaque backing prevents translucent selectionBg
          from revealing the hidden swipe trays underneath. */}
      <Animated.View
        style={{
          backgroundColor: colors.bgCanvas,
          borderRadius: isCard ? radii.sheet : 0,
          transform: [{ translateX }],
        }}
        {...panResponder.panHandlers}
      >
        <SurfaceRow
          testID={`email-row-${thread.id}`}
          selected={selected}
          isLast={isLast}
          accessibilityLabel={`${thread.is_read ? '' : 'Unread, '}${thread.from.name}: ${thread.subject}`}
          onPress={() => {
            if (effectiveRestingOffset !== 0) {
              onSwipeOpenChange(false);
              animateTo(0);
              return;
            }
            onSelect(thread.id);
          }}
          style={[
            isCard && styles.cardInsideSwipe,
            rowBackgroundOverride,
          ]}
        >
          <View style={showAvatar ? styles.rowWithAvatar : undefined}>
            {showAvatar ? (
              <View
                testID={`email-avatar-${thread.id}`}
                style={[
                  styles.avatarTile,
                  {
                    backgroundColor: thread.is_read ? colors.badgeBg : colors.accentSoft,
                    borderColor: thread.is_read ? colors.borderHairline : colors.selectionBorder,
                  },
                ]}
              >
                <Text
                  style={[
                    typography.caption,
                    styles.avatarText,
                    { color: thread.is_read ? colors.badgeText : colors.accentText },
                  ]}
                >
                  {getInitials(thread.from.name)}
                </Text>
              </View>
            ) : null}

            <View style={showAvatar ? styles.rowBodyColumn : undefined}>
              {/* Top metadata line: unread dot, pin, sender, message count, attachment, time */}
          <View style={styles.topRow}>
            <View style={styles.senderCluster}>
              {!thread.is_read ? (
                <View
                  testID={`email-unread-dot-${thread.id}`}
                  style={[styles.unreadDot, { backgroundColor: colors.accent }]}
                />
              ) : null}
              {thread.is_pinned ? (
                <Pin size={11} color={colors.accentText} strokeWidth={2.2} />
              ) : null}
              <Text
                numberOfLines={1}
                style={[
                  thread.is_read ? typography.bodyMedium : typography.bodySemibold,
                  styles.senderName,
                  { color: colors.textPrimary },
                ]}
              >
                {thread.from.name}
              </Text>
              {thread.message_count > 1 ? (
                <View
                  testID={`email-count-pill-${thread.id}`}
                  style={[
                    styles.countPill,
                    {
                      backgroundColor: colors.badgeBg,
                      borderRadius: radii.xs,
                    },
                  ]}
                >
                  <Text
                    style={[
                      typography.monoSmall,
                      styles.tabular,
                      { color: colors.badgeText },
                    ]}
                  >
                    {thread.message_count}
                  </Text>
                </View>
              ) : null}
            </View>

            <View style={styles.metaRight}>
              {thread.has_attachments ? (
                <View
                  testID={`email-attachment-icon-${thread.id}`}
                  accessibilityLabel="Has attachments"
                >
                  <Paperclip
                    size={12}
                    color={colors.textMuted}
                    strokeWidth={2}
                  />
                </View>
              ) : null}
              <Text
                style={[
                  typography.monoSmall,
                  styles.tabular,
                  {
                    color: thread.is_read ? colors.textMuted : colors.accentText,
                  },
                ]}
              >
                {thread.display_time}
              </Text>
            </View>
          </View>

          {/* Subject + star toggle */}
          <View style={styles.subjectRow}>
            <Text
              numberOfLines={1}
              style={[
                thread.is_read ? typography.body : typography.bodyMedium,
                styles.subjectText,
                { color: colors.textPrimary },
              ]}
            >
              {thread.subject}
            </Text>

            <Pressable
              testID={`email-star-button-${thread.id}`}
              onPress={(event) => {
                event.stopPropagation();
                void Haptics.selectionAsync().catch(() => undefined);
                onToggleStar(thread.id);
              }}
              hitSlop={10}
              accessibilityRole="button"
              accessibilityLabel={
                thread.is_flagged
                  ? `Unstar ${thread.subject}`
                  : `Star ${thread.subject}`
              }
              accessibilityState={{ selected: thread.is_flagged }}
              style={styles.starButton}
            >
              <Star
                size={15}
                color={thread.is_flagged ? colors.statusWarn : colors.textMuted}
                fill={thread.is_flagged ? colors.statusWarn : 'transparent'}
                strokeWidth={1.85}
              />
            </Pressable>
          </View>

          {/* Snippet or Draft inline preview */}
          <Text
            numberOfLines={2}
            style={[typography.secondary, styles.snippet, { color: colors.textSecondary }]}
          >
            {thread.has_draft && thread.draft_snippet ? (
              <>
                <Text style={[typography.caption, { color: colors.statusErr }]}>
                  {'Draft · '}
                </Text>
                {thread.draft_snippet}
              </>
            ) : (
              thread.snippet
            )}
          </Text>

          {/* Bottom chips + quiet accessible quick actions (Read/Unread & Archive) */}
          <View style={styles.footerRow}>
            <View style={styles.labelsWrap}>
              {thread.labels.map((label) => (
                <View
                  key={label}
                  style={[
                    styles.labelChip,
                    {
                      backgroundColor: colors.badgeBg,
                      borderColor: colors.borderHairline,
                      borderRadius: labelChipRadius,
                    },
                  ]}
                >
                  <Text style={[typography.micro, { color: colors.badgeText }]}>
                    {label}
                  </Text>
                </View>
              ))}
            </View>

            <View style={styles.quickActions}>
              <Pressable
                testID={`email-quick-read-${thread.id}`}
                onPress={(event) => {
                  event.stopPropagation();
                  triggerReadAction();
                }}
                hitSlop={8}
                accessibilityRole="button"
                accessibilityLabel={`${readActionLabel} ${thread.subject}`}
                style={({ pressed }) => [
                  styles.quickActionBtn,
                  {
                    borderRadius: radii.xs,
                    backgroundColor: pressed ? colors.bgHover : 'transparent',
                  },
                ]}
              >
                {thread.is_read ? (
                  <Mail size={13} color={colors.textMuted} strokeWidth={1.8} />
                ) : (
                  <MailOpen size={13} color={colors.accentText} strokeWidth={1.8} />
                )}
              </Pressable>
              <Pressable
                testID={`email-quick-archive-${thread.id}`}
                onPress={(event) => {
                  event.stopPropagation();
                  triggerArchiveAction();
                }}
                hitSlop={8}
                accessibilityRole="button"
                accessibilityLabel={`${archiveActionLabel} ${thread.subject}`}
                style={({ pressed }) => [
                  styles.quickActionBtn,
                  {
                    borderRadius: radii.xs,
                    backgroundColor: pressed ? colors.bgHover : 'transparent',
                  },
                ]}
              >
                {isArchived ? (
                  <ArchiveRestore size={13} color={colors.accentText} strokeWidth={1.8} />
                ) : (
                  <Archive size={13} color={colors.textMuted} strokeWidth={1.8} />
                )}
              </Pressable>
            </View>
          </View>
            </View>
          </View>
        </SurfaceRow>
      </Animated.View>
    </View>
  );
}

const styles = StyleSheet.create({
  swipeContainer: {
    position: 'relative',
  },
  rowWithAvatar: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 10,
  },
  avatarTile: {
    width: 34,
    height: 34,
    borderRadius: 17,
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center',
    marginTop: 2,
    flexShrink: 0,
  },
  avatarText: {
    fontWeight: '600',
    letterSpacing: 0.2,
  },
  rowBodyColumn: {
    flex: 1,
    minWidth: 0,
  },
  cardInsideSwipe: {
    marginHorizontal: 0,
    marginBottom: 0,
  },
  actionsBackdrop: {
    position: 'absolute',
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'stretch',
  },
  swipeTray: {
    width: SWIPE_SNAP_WIDTH,
    alignItems: 'center',
    justifyContent: 'center',
    gap: 4,
    paddingHorizontal: 8,
  },
  swipeTrayLeft: {
    alignItems: 'center',
  },
  swipeTrayRight: {
    alignItems: 'center',
    borderLeftWidth: 1,
  },
  topRow: {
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
  senderName: {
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
  subjectRow: {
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
  footerRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
    marginTop: 6,
  },
  labelsWrap: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: 5,
    flex: 1,
  },
  labelChip: {
    borderWidth: 1,
    paddingHorizontal: 6,
    paddingVertical: 1,
  },
  quickActions: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    flexShrink: 0,
  },
  quickActionBtn: {
    width: 26,
    height: 24,
    alignItems: 'center',
    justifyContent: 'center',
  },
});
