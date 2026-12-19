import * as Haptics from 'expo-haptics';
import {
  Archive,
  ArchiveRestore,
  ChevronDown,
  ChevronRight,
  FileText,
  Mail,
  MailOpen,
  Paperclip,
  Reply,
  Send,
  Star,
  X,
} from 'lucide-react-native';
import React, { useMemo, useState } from 'react';
import {
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';

import { HairlineDivider } from '@/surfaces';
import type { SyntheticMailMessage, SyntheticMailThread } from '@/synthetic';
import { useTheme } from '@/theme';

import {
  formatAttachmentSize,
  getInitials,
  splitInlineCodeSegments,
} from './types';

export interface EmailThreadViewProps {
  readonly thread: SyntheticMailThread;
  readonly onToggleStar: (threadId: string) => void;
  readonly onToggleRead: (threadId: string) => void;
  readonly onArchiveToggle: (threadId: string) => void;
  readonly onSendReply: (threadId: string, body: string) => void;
}

function isMessageDefaultExpanded(
  message: SyntheticMailMessage,
  index: number,
  total: number,
): boolean {
  return index === total - 1 || !message.is_read;
}

interface MessageItemProps {
  readonly message: SyntheticMailMessage;
  readonly expanded: boolean;
  readonly isLast: boolean;
  readonly onToggleExpand: (messageId: string) => void;
}

function MessageItem({
  message,
  expanded,
  isLast,
  onToggleExpand,
}: MessageItemProps) {
  const { theme, effectiveSurface } = useTheme();
  const { colors, radii, spacing, surfaceMetrics, typography } = theme;
  const isCard = surfaceMetrics.itemUsesCard;
  const chipRadius = effectiveSurface === 'flat' ? radii.xs : radii.sm;

  const initials = getInitials(message.from.name);
  const toLine = message.to.map((addr) => addr.name).join(', ');
  const ccLine = message.cc.map((addr) => addr.name).join(', ');

  const containerStyle = isCard
    ? {
        backgroundColor: colors.bgElevated,
        borderColor: colors.borderHairline,
        borderWidth: 1,
        borderRadius: surfaceMetrics.itemRadius,
        padding: spacing.lg,
      }
    : {
        paddingVertical: spacing.lg,
        paddingHorizontal: surfaceMetrics.contentPaddingHorizontal,
        backgroundColor: colors.bgCanvas,
      };

  return (
    <View testID={`email-message-${message.id}`}>
      <View style={containerStyle}>
        <Pressable
          testID={`email-message-toggle-${message.id}`}
          onPress={() => onToggleExpand(message.id)}
          accessibilityRole="button"
          accessibilityLabel={
            expanded
              ? `Collapse message from ${message.from.name}`
              : `Expand message from ${message.from.name}`
          }
          accessibilityState={{ expanded }}
          style={styles.messageHeader}
        >
          <View
            style={[
              styles.avatar,
              {
                backgroundColor: expanded ? colors.accentSoft : colors.bgSubtle,
                borderColor: colors.borderHairline,
              },
            ]}
          >
            <Text
              style={[
                typography.caption,
                { color: expanded ? colors.accentText : colors.textSecondary },
              ]}
            >
              {initials}
            </Text>
          </View>

          <View style={styles.senderMeta}>
            <View style={styles.senderTopLine}>
              <Text
                numberOfLines={1}
                style={[
                  typography.bodySemibold,
                  styles.flexShrink,
                  { color: colors.textPrimary },
                ]}
              >
                {message.from.name}
              </Text>
              <Text
                style={[
                  typography.monoSmall,
                  styles.tabular,
                  { color: colors.textMuted },
                ]}
              >
                {message.display_time}
              </Text>
            </View>

            {expanded ? (
              <Text
                numberOfLines={1}
                style={[typography.caption, { color: colors.textMuted }]}
              >
                {`<${message.from.address}>`}
              </Text>
            ) : (
              <Text
                numberOfLines={1}
                style={[typography.secondary, { color: colors.textSecondary }]}
              >
                {message.snippet}
              </Text>
            )}
          </View>

          <View style={styles.chevronWrap}>
            {expanded ? (
              <ChevronDown size={15} color={colors.textMuted} strokeWidth={1.9} />
            ) : (
              <ChevronRight size={15} color={colors.textMuted} strokeWidth={1.9} />
            )}
          </View>
        </Pressable>

        {expanded ? (
          <View style={[styles.messageBodyWrap, { marginTop: spacing.md, gap: spacing.md }]}>
            <View
              style={[
                styles.recipientsBox,
                {
                  borderColor: colors.borderHairline,
                  backgroundColor: colors.bgSubtle,
                  borderRadius: chipRadius,
                },
              ]}
            >
              <Text style={[typography.caption, { color: colors.textSecondary }]}>
                <Text style={{ color: colors.textMuted }}>{'To: '}</Text>
                {toLine}
              </Text>
              {ccLine.length > 0 ? (
                <Text style={[typography.caption, { color: colors.textSecondary }]}>
                  <Text style={{ color: colors.textMuted }}>{'Cc: '}</Text>
                  {ccLine}
                </Text>
              ) : null}
            </View>

            <View style={{ gap: spacing.sm + 2 }}>
              {message.body_paragraphs.map((paragraph, pIdx) => {
                const segments = splitInlineCodeSegments(paragraph);
                return (
                  <Text
                    key={`${message.id}-p-${pIdx}`}
                    style={[typography.body, styles.bodyCopy, { color: colors.textPrimary }]}
                  >
                    {segments.map((segment, sIdx) =>
                      segment.isMono ? (
                        <Text
                          key={`${message.id}-p-${pIdx}-s-${sIdx}`}
                          style={[
                            typography.mono,
                            {
                              color: colors.accentText,
                              backgroundColor: colors.bgCode,
                            },
                          ]}
                        >
                          {segment.text}
                        </Text>
                      ) : (
                        <React.Fragment key={`${message.id}-p-${pIdx}-s-${sIdx}`}>
                          {segment.text}
                        </React.Fragment>
                      ),
                    )}
                  </Text>
                );
              })}
            </View>

            {message.attachments.length > 0 ? (
              <View style={styles.attachmentsWrap}>
                {message.attachments.map((attachment) => (
                  <View
                    key={attachment.id}
                    testID={`email-attachment-chip-${attachment.id}`}
                    style={[
                      styles.attachmentChip,
                      {
                        backgroundColor: colors.bgSubtle,
                        borderColor: colors.borderHairline,
                        borderRadius: chipRadius,
                      },
                    ]}
                  >
                    <FileText size={14} color={colors.accentText} strokeWidth={1.85} />
                    <Text
                      numberOfLines={1}
                      style={[
                        typography.caption,
                        styles.attachmentName,
                        { color: colors.textPrimary },
                      ]}
                    >
                      {attachment.filename}
                    </Text>
                    <Text
                      style={[
                        typography.monoSmall,
                        styles.tabular,
                        { color: colors.textMuted },
                      ]}
                    >
                      {formatAttachmentSize(attachment.size_bytes)}
                    </Text>
                  </View>
                ))}
              </View>
            ) : null}
          </View>
        ) : null}
      </View>

      {!isCard && !isLast ? <HairlineDivider /> : null}
    </View>
  );
}

/**
 * Calm conversation reading view with thread toolbar, expandable messages,
 * attachment chips, and an in-memory quick-reply prototype composer.
 */
export function EmailThreadView({
  thread,
  onToggleStar,
  onToggleRead,
  onArchiveToggle,
  onSendReply,
}: EmailThreadViewProps) {
  const { theme, effectiveSurface } = useTheme();
  const { colors, radii, spacing, surfaceMetrics, typography } = theme;

  const [expandedOverrides, setExpandedOverrides] = useState<
    Readonly<Record<string, boolean>>
  >({});
  const [replyOpen, setReplyOpen] = useState(false);
  const [replyDraft, setReplyDraft] = useState(thread.draft_snippet ?? '');

  const isCard = surfaceMetrics.itemUsesCard;
  const isArchived = thread.folder === 'archive';
  const controlRadius = effectiveSurface === 'flat' ? radii.xs : radii.md;

  const totalAttachments = useMemo(
    () => thread.messages.reduce((sum, msg) => sum + msg.attachments.length, 0),
    [thread.messages],
  );

  const isMessageExpanded = (message: SyntheticMailMessage, index: number): boolean => {
    const override = expandedOverrides[message.id];
    if (override !== undefined) {
      return override;
    }
    return isMessageDefaultExpanded(message, index, thread.messages.length);
  };

  const toggleMessage = (message: SyntheticMailMessage, index: number) => {
    const current = isMessageExpanded(message, index);
    setExpandedOverrides((prev) => ({ ...prev, [message.id]: !current }));
  };

  const handleSubmitReply = () => {
    const trimmed = replyDraft.trim();
    if (!trimmed) {
      return;
    }
    void Haptics.selectionAsync().catch(() => undefined);
    onSendReply(thread.id, trimmed);
    setReplyDraft('');
    setReplyOpen(false);
  };

  return (
    <ScrollView
      testID="email-thread-view"
      style={{ flex: 1, backgroundColor: colors.bgCanvas }}
      contentContainerStyle={{ paddingBottom: spacing.xxxl }}
      showsVerticalScrollIndicator={false}
    >
      {/* Thread header & toolbar */}
      <View
        style={[
          styles.threadHeader,
          {
            paddingHorizontal: surfaceMetrics.contentPaddingHorizontal,
            paddingTop: spacing.lg,
            paddingBottom: spacing.md,
            borderBottomColor: colors.borderHairline,
          },
        ]}
      >
        <Text
          testID="email-thread-subject"
          accessibilityRole="header"
          style={[typography.title, { color: colors.textPrimary }]}
        >
          {thread.subject}
        </Text>

        <View style={styles.metaStrip}>
          <Text style={[typography.monoSmall, styles.tabular, { color: colors.textMuted }]}>
            {`${thread.messages.length} ${thread.messages.length === 1 ? 'message' : 'messages'}`}
          </Text>
          {totalAttachments > 0 ? (
            <View style={styles.metaPillInline}>
              <Paperclip size={11} color={colors.textMuted} strokeWidth={2} />
              <Text style={[typography.monoSmall, styles.tabular, { color: colors.textMuted }]}>
                {totalAttachments}
              </Text>
            </View>
          ) : null}
          {thread.labels.map((label) => (
            <View
              key={label}
              style={[
                styles.headerLabelChip,
                {
                  backgroundColor: colors.badgeBg,
                  borderColor: colors.borderHairline,
                  borderRadius: effectiveSurface === 'flat' ? radii.xs : radii.sm,
                },
              ]}
            >
              <Text style={[typography.micro, { color: colors.badgeText }]}>{label}</Text>
            </View>
          ))}
        </View>

        {/* Action toolbar */}
        <View style={[styles.toolbar, { marginTop: spacing.md, gap: spacing.xs + 2 }]}>
          <Pressable
            testID="email-thread-reply-button"
            onPress={() => setReplyOpen((prev) => !prev)}
            accessibilityRole="button"
            accessibilityLabel="Reply"
            accessibilityState={{ expanded: replyOpen }}
            style={({ pressed }) => [
              styles.toolbarBtn,
              {
                borderRadius: controlRadius,
                borderColor: replyOpen ? colors.selectionBorder : colors.borderHairline,
                backgroundColor: replyOpen
                  ? colors.selectionBg
                  : pressed
                    ? colors.bgHover
                    : colors.bgElevated,
              },
            ]}
          >
            <Reply
              size={14}
              color={replyOpen ? colors.accentText : colors.textSecondary}
              strokeWidth={1.9}
            />
            <Text
              style={[
                typography.caption,
                { color: replyOpen ? colors.accentText : colors.textPrimary },
              ]}
            >
              Reply
            </Text>
          </Pressable>

          <Pressable
            testID="email-thread-archive-button"
            onPress={() => {
              void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => undefined);
              onArchiveToggle(thread.id);
            }}
            accessibilityRole="button"
            accessibilityLabel={isArchived ? 'Move to inbox' : 'Archive thread'}
            style={({ pressed }) => [
              styles.toolbarBtn,
              {
                borderRadius: controlRadius,
                borderColor: colors.borderHairline,
                backgroundColor: pressed ? colors.bgHover : colors.bgElevated,
              },
            ]}
          >
            {isArchived ? (
              <ArchiveRestore size={14} color={colors.accentText} strokeWidth={1.9} />
            ) : (
              <Archive size={14} color={colors.textSecondary} strokeWidth={1.9} />
            )}
            <Text style={[typography.caption, { color: colors.textPrimary }]}>
              {isArchived ? 'Inbox' : 'Archive'}
            </Text>
          </Pressable>

          <Pressable
            testID="email-thread-star-button"
            onPress={() => {
              void Haptics.selectionAsync().catch(() => undefined);
              onToggleStar(thread.id);
            }}
            accessibilityRole="button"
            accessibilityLabel={thread.is_flagged ? 'Unstar thread' : 'Star thread'}
            accessibilityState={{ selected: thread.is_flagged }}
            style={({ pressed }) => [
              styles.toolbarBtn,
              {
                borderRadius: controlRadius,
                borderColor: thread.is_flagged ? colors.selectionBorder : colors.borderHairline,
                backgroundColor: thread.is_flagged
                  ? colors.selectionBg
                  : pressed
                    ? colors.bgHover
                    : colors.bgElevated,
              },
            ]}
          >
            <Star
              size={14}
              color={thread.is_flagged ? colors.statusWarn : colors.textSecondary}
              fill={thread.is_flagged ? colors.statusWarn : 'transparent'}
              strokeWidth={1.9}
            />
            <Text style={[typography.caption, { color: colors.textPrimary }]}>
              {thread.is_flagged ? 'Starred' : 'Star'}
            </Text>
          </Pressable>

          <Pressable
            testID="email-thread-read-button"
            onPress={() => {
              void Haptics.selectionAsync().catch(() => undefined);
              onToggleRead(thread.id);
            }}
            accessibilityRole="button"
            accessibilityLabel={thread.is_read ? 'Mark unread' : 'Mark read'}
            style={({ pressed }) => [
              styles.toolbarBtn,
              {
                borderRadius: controlRadius,
                borderColor: colors.borderHairline,
                backgroundColor: pressed ? colors.bgHover : colors.bgElevated,
              },
            ]}
          >
            {thread.is_read ? (
              <Mail size={14} color={colors.textSecondary} strokeWidth={1.9} />
            ) : (
              <MailOpen size={14} color={colors.accentText} strokeWidth={1.9} />
            )}
            <Text style={[typography.caption, { color: colors.textPrimary }]}>
              {thread.is_read ? 'Unread' : 'Read'}
            </Text>
          </Pressable>
        </View>
      </View>

      {/* Optional inline prototype reply composer */}
      {replyOpen ? (
        <View
          testID="email-reply-composer"
          style={[
            styles.replyBox,
            {
              marginHorizontal: surfaceMetrics.contentPaddingHorizontal,
              marginTop: spacing.md,
              backgroundColor: colors.bgSubtle,
              borderColor: colors.selectionBorder,
              borderRadius: isCard ? surfaceMetrics.itemRadius : controlRadius,
              padding: spacing.md,
              gap: spacing.sm,
            },
          ]}
        >
          <View style={styles.replyHeader}>
            <Text style={[typography.caption, { color: colors.textSecondary }]}>
              {`Replying to ${thread.from.name}`}
            </Text>
            <Pressable
              testID="email-reply-dismiss"
              onPress={() => setReplyOpen(false)}
              hitSlop={8}
              accessibilityRole="button"
              accessibilityLabel="Close reply"
            >
              <X size={15} color={colors.textMuted} />
            </Pressable>
          </View>
          <TextInput
            testID="email-reply-input"
            value={replyDraft}
            onChangeText={setReplyDraft}
            placeholder="Write a quick reply (local prototype)…"
            placeholderTextColor={colors.textMuted}
            multiline
            style={[
              typography.body,
              styles.replyInput,
              {
                color: colors.textPrimary,
                backgroundColor: colors.bgCanvas,
                borderColor: colors.borderHairline,
                borderRadius: controlRadius,
              },
            ]}
          />
          <View style={styles.replyActions}>
            <Pressable
              testID="email-reply-send"
              onPress={handleSubmitReply}
              disabled={replyDraft.trim().length === 0}
              accessibilityRole="button"
              accessibilityLabel="Send reply"
              style={({ pressed }) => [
                styles.sendBtn,
                {
                  borderRadius: controlRadius,
                  backgroundColor:
                    replyDraft.trim().length === 0
                      ? colors.bgHover
                      : pressed
                        ? colors.accentHover
                        : colors.accent,
                },
              ]}
            >
              <Send
                size={13}
                color={
                  replyDraft.trim().length === 0 ? colors.textMuted : colors.accentFg
                }
                strokeWidth={2}
              />
              <Text
                style={[
                  typography.caption,
                  {
                    color:
                      replyDraft.trim().length === 0 ? colors.textMuted : colors.accentFg,
                  },
                ]}
              >
                Send reply
              </Text>
            </Pressable>
          </View>
        </View>
      ) : null}

      {/* Conversation messages */}
      <View
        style={
          isCard
            ? {
                padding: spacing.md,
                gap: spacing.sm + 2,
              }
            : undefined
        }
      >
        {thread.messages.map((message, idx) => (
          <MessageItem
            key={message.id}
            message={message}
            expanded={isMessageExpanded(message, idx)}
            isLast={idx === thread.messages.length - 1}
            onToggleExpand={() => toggleMessage(message, idx)}
          />
        ))}
      </View>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  threadHeader: {
    borderBottomWidth: 1,
  },
  metaStrip: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: 8,
    marginTop: 6,
  },
  metaPillInline: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 3,
  },
  headerLabelChip: {
    borderWidth: 1,
    paddingHorizontal: 6,
    paddingVertical: 1,
  },
  toolbar: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
  },
  toolbarBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    minHeight: 36,
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderWidth: 1,
  },
  replyBox: {
    borderWidth: 1,
  },
  replyHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  replyInput: {
    minHeight: 76,
    borderWidth: 1,
    paddingHorizontal: 10,
    paddingVertical: 8,
    textAlignVertical: 'top',
  },
  replyActions: {
    flexDirection: 'row',
    justifyContent: 'flex-end',
  },
  sendBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    minHeight: 36,
    paddingHorizontal: 12,
    paddingVertical: 6,
  },
  messageHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
  },
  avatar: {
    width: 34,
    height: 34,
    borderRadius: 999,
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center',
    flexShrink: 0,
  },
  senderMeta: {
    flex: 1,
    minWidth: 0,
    gap: 1,
  },
  senderTopLine: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
  },
  flexShrink: {
    flexShrink: 1,
  },
  tabular: {
    fontVariant: ['tabular-nums'],
  },
  chevronWrap: {
    flexShrink: 0,
    paddingLeft: 4,
  },
  messageBodyWrap: {
    minWidth: 0,
  },
  recipientsBox: {
    borderWidth: 1,
    paddingHorizontal: 10,
    paddingVertical: 6,
    gap: 2,
  },
  bodyCopy: {
    lineHeight: 22,
  },
  attachmentsWrap: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 8,
  },
  attachmentChip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    borderWidth: 1,
    paddingHorizontal: 10,
    paddingVertical: 6,
    maxWidth: '100%',
  },
  attachmentName: {
    flexShrink: 1,
  },
});
