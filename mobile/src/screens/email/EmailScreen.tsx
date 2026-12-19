import { Inbox, Mail, Undo2, X } from 'lucide-react-native';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';

import { useResponsiveLayout } from '@/layout';
import {
  ShellHeaderPicker,
  useOptionalShell,
  useShellHeaderSlot,
  type ShellHeaderPickerOption,
  type ShellHeaderSlotConfig,
} from '@/navigation';
import { TwoPaneLayout } from '@/surfaces';
import {
  syntheticMailThreads,
  syntheticUser,
  type SyntheticMailMessage,
  type SyntheticMailThread,
} from '@/synthetic';
import { useTheme } from '@/theme';

import { EmailFilterBar } from './EmailFilterBar';
import { EmailThreadView } from './EmailThreadView';
import { SwipeableEmailRow } from './SwipeableEmailRow';
import {
  EMAIL_FILTER_OPTIONS,
  getEmailFilterCounts,
  matchesEmailFilter,
  type ArchivedUndoState,
  type EmailMailboxFilter,
} from './types';

export interface EmailScreenProps {
  readonly initialThreads?: readonly SyntheticMailThread[];
}

/**
 * Outpost Mobile Wave 0 Email prototype screen:
 * - Mailbox filter chips (Inbox, Unread, Starred, Drafts, Archive) with live counts
 * - Tactile horizontal swipe rows (Read/Unread & Archive) + Undo banner
 * - Responsive 2-pane reader on tablets (>= 800pt) and single-pane drill-in on phones
 */
export function EmailScreen({ initialThreads = syntheticMailThreads }: EmailScreenProps) {
  const layout = useResponsiveLayout();
  const shell = useOptionalShell();
  const { theme, effectiveSurface } = useTheme();
  const { colors, radii, spacing, surfaceMetrics, typography } = theme;

  const [threads, setThreads] = useState<readonly SyntheticMailThread[]>(initialThreads);
  const [filter, setFilter] = useState<EmailMailboxFilter>('inbox');
  const [showAvatars, setShowAvatars] = useState(true);
  const [selectedId, setSelectedId] = useState<string>(initialThreads[0]?.id ?? '');
  const [detailOpen, setDetailOpen] = useState(false);
  const [openSwipeId, setOpenSwipeId] = useState<string | null>(null);
  const [undoBanner, setUndoBanner] = useState<ArchivedUndoState | null>(null);

  const lastReselectRef = useRef(shell?.reselectCount ?? 0);
  useEffect(() => {
    if (
      shell &&
      shell.reselectRoute === 'email' &&
      shell.reselectCount !== lastReselectRef.current
    ) {
      lastReselectRef.current = shell.reselectCount;
      setDetailOpen(false);
    }
  }, [shell]);

  const counts = useMemo(() => getEmailFilterCounts(threads), [threads]);

  const visibleThreads = useMemo(
    () => threads.filter((thread) => matchesEmailFilter(thread, filter)),
    [threads, filter],
  );

  const selectedThread = useMemo(() => {
    const exact = visibleThreads.find((t) => t.id === selectedId);
    if (exact) {
      return exact;
    }
    return visibleThreads[0] ?? null;
  }, [visibleThreads, selectedId]);

  const handleSelectFilter = useCallback(
    (nextFilter: EmailMailboxFilter) => {
      setFilter(nextFilter);
      setOpenSwipeId(null);
      setDetailOpen(false);
      const nextVisible = threads.filter((t) => matchesEmailFilter(t, nextFilter));
      if (!nextVisible.some((t) => t.id === selectedId)) {
        setSelectedId(nextVisible[0]?.id ?? '');
      }
    },
    [selectedId, threads],
  );

  const handleToggleQuickFilter = useCallback(
    (quickFilter: EmailMailboxFilter) => {
      handleSelectFilter(filter === quickFilter ? 'inbox' : quickFilter);
    },
    [filter, handleSelectFilter],
  );

  const mailboxOptions = useMemo<readonly ShellHeaderPickerOption<EmailMailboxFilter>[]>(
    () =>
      EMAIL_FILTER_OPTIONS.map((option) => ({
        id: option.id,
        label: option.label,
        count: counts[option.id],
        testID: `email-mailbox-option-${option.id}`,
        countTestID: `email-mailbox-count-${option.id}`,
      })),
    [counts],
  );

  const hasAttachedStrip = layout.paneCount === 1 && !detailOpen;

  const headerSlot = useMemo<ShellHeaderSlotConfig>(
    () => ({
      title: (
        <ShellHeaderPicker
          testID="email-mailbox-picker"
          menuTitle="Mailboxes"
          accessibilityPrefix="Mailbox"
          selectedId={filter}
          options={mailboxOptions}
          showTriggerCount
          triggerCountTestID="email-mailbox-picker-count"
          onSelect={handleSelectFilter}
        />
      ),
      hasAttachedStrip,
    }),
    [filter, handleSelectFilter, hasAttachedStrip, mailboxOptions],
  );

  const inShellHeader = useShellHeaderSlot('email', headerSlot);

  const handleSelectThread = useCallback((threadId: string) => {
    setSelectedId(threadId);
    setDetailOpen(true);
    setOpenSwipeId(null);
    setThreads((prev) =>
      prev.map((thread) =>
        thread.id === threadId && !thread.is_read
          ? {
              ...thread,
              is_read: true,
              unread_count: 0,
              messages: thread.messages.map((msg) => ({ ...msg, is_read: true })),
            }
          : thread,
      ),
    );
  }, []);

  const handleToggleStar = useCallback((threadId: string) => {
    setThreads((prev) =>
      prev.map((thread) =>
        thread.id === threadId
          ? { ...thread, is_flagged: !thread.is_flagged }
          : thread,
      ),
    );
  }, []);

  const handleToggleRead = useCallback((threadId: string) => {
    setThreads((prev) =>
      prev.map((thread) => {
        if (thread.id !== threadId) {
          return thread;
        }
        const nextRead = !thread.is_read;
        return {
          ...thread,
          is_read: nextRead,
          unread_count: nextRead ? 0 : 1,
          messages: thread.messages.map((msg, idx) =>
            idx === thread.messages.length - 1 ? { ...msg, is_read: nextRead } : msg,
          ),
        };
      }),
    );
  }, []);

  const handleArchiveToggle = useCallback(
    (threadId: string) => {
      const target = threads.find((t) => t.id === threadId);
      if (!target) {
        return;
      }

      const nextFolder: SyntheticMailThread['folder'] =
        target.folder === 'archive' ? 'inbox' : 'archive';

      setThreads((prev) =>
        prev.map((thread) =>
          thread.id === threadId ? { ...thread, folder: nextFolder } : thread,
        ),
      );

      if (nextFolder === 'archive') {
        setUndoBanner({
          threadId: target.id,
          subject: target.subject,
          previousFolder: target.folder,
        });
      } else if (undoBanner?.threadId === threadId) {
        setUndoBanner(null);
      }

      if (selectedId === threadId) {
        setDetailOpen(false);
      }
    },
    [selectedId, threads, undoBanner],
  );

  const handleUndoArchive = useCallback(() => {
    if (!undoBanner) {
      return;
    }
    const { threadId, previousFolder } = undoBanner;
    setThreads((prev) =>
      prev.map((thread) =>
        thread.id === threadId ? { ...thread, folder: previousFolder } : thread,
      ),
    );
    setSelectedId(threadId);
    setUndoBanner(null);
  }, [undoBanner]);

  const handleSendReply = useCallback((threadId: string, body: string) => {
    setThreads((prev) =>
      prev.map((thread) => {
        if (thread.id !== threadId) {
          return thread;
        }
        const newMessage: SyntheticMailMessage = {
          id: `${threadId}-reply-${thread.messages.length + 1}`,
          thread_id: threadId,
          account_id: thread.account_id,
          folder_id: 'fld_sent',
          from: {
            name: syntheticUser.display_name,
            address: syntheticUser.email,
          },
          to: [thread.from],
          cc: [],
          subject: thread.subject.startsWith('Re:')
            ? thread.subject
            : `Re: ${thread.subject}`,
          sent_at: '2026-12-18T18:00:00Z',
          display_time: 'Just now',
          snippet: body,
          body_paragraphs: [body],
          is_read: true,
          is_flagged: false,
          has_attachments: false,
          attachments: [],
        };
        return {
          ...thread,
          snippet: body,
          display_time: 'Just now',
          latest_message_id: newMessage.id,
          message_count: thread.messages.length + 1,
          has_draft: false,
          draft_snippet: undefined,
          messages: [...thread.messages, newMessage],
        };
      }),
    );
  }, []);

  const listPane = (
    <View style={styles.listPaneWrap}>
      <EmailFilterBar
        activeFilter={filter}
        counts={counts}
        showAvatars={showAvatars}
        mode={inShellHeader ? 'quick-filters' : 'full'}
        isAttachedToHeader={hasAttachedStrip && inShellHeader}
        onToggleAvatars={() => setShowAvatars((prev) => !prev)}
        onSelectFilter={inShellHeader ? handleToggleQuickFilter : handleSelectFilter}
      />

      {visibleThreads.length === 0 ? (
        <View testID="email-empty-state" style={[styles.emptyState, { padding: spacing.xxl }]}>
          <Inbox size={26} color={colors.textMuted} strokeWidth={1.6} />
          <Text style={[typography.bodyMedium, { color: colors.textPrimary }]}>
            {`No messages in ${filter.charAt(0).toUpperCase() + filter.slice(1)}`}
          </Text>
          <Text style={[typography.secondary, styles.emptyCopy, { color: colors.textSecondary }]}>
            Everything in this view is clear.
          </Text>
          {filter !== 'inbox' ? (
            <Pressable
              testID="email-empty-reset-filter"
              onPress={() => handleSelectFilter('inbox')}
              accessibilityRole="button"
              accessibilityLabel="Show Inbox"
              style={({ pressed }) => [
                styles.resetButton,
                {
                  borderRadius: effectiveSurface === 'flat' ? radii.xs : radii.md,
                  borderColor: colors.borderHairline,
                  backgroundColor: pressed ? colors.bgHover : colors.bgElevated,
                },
              ]}
            >
              <Text style={[typography.caption, { color: colors.accentText }]}>
                Show Inbox
              </Text>
            </Pressable>
          ) : null}
        </View>
      ) : (
        <ScrollView
          testID="email-thread-list"
          contentContainerStyle={{
            paddingVertical: surfaceMetrics.itemUsesCard ? spacing.md : 0,
            paddingBottom: undoBanner ? 72 : spacing.xxl,
          }}
          showsVerticalScrollIndicator={false}
        >
          {visibleThreads.map((thread, idx) => (
            <SwipeableEmailRow
              key={thread.id}
              thread={thread}
              selected={selectedThread?.id === thread.id}
              isLast={idx === visibleThreads.length - 1}
              showAvatar={showAvatars}
              isSwipeOpen={openSwipeId === thread.id}
              onSwipeOpenChange={(open) => setOpenSwipeId(open ? thread.id : null)}
              onSelect={handleSelectThread}
              onToggleStar={handleToggleStar}
              onToggleRead={handleToggleRead}
              onArchiveToggle={handleArchiveToggle}
            />
          ))}
        </ScrollView>
      )}

      {undoBanner ? (
        <View
          testID="email-undo-banner"
          accessibilityRole="alert"
          style={[
            styles.undoBanner,
            {
              backgroundColor: colors.bgElevated,
              borderColor: colors.borderStrong,
              borderRadius: effectiveSurface === 'flat' ? radii.xs : radii.md,
              margin: spacing.md,
            },
          ]}
        >
          <Text
            numberOfLines={1}
            style={[typography.secondary, styles.undoLabel, { color: colors.textPrimary }]}
          >
            {`Archived · ${undoBanner.subject}`}
          </Text>
          <Pressable
            testID="email-undo-button"
            onPress={handleUndoArchive}
            accessibilityRole="button"
            accessibilityLabel="Undo archive"
            style={({ pressed }) => [
              styles.undoAction,
              {
                borderRadius: radii.xs,
                backgroundColor: pressed ? colors.bgHover : colors.selectionBg,
              },
            ]}
          >
            <Undo2 size={13} color={colors.accentText} strokeWidth={2} />
            <Text style={[typography.caption, { color: colors.accentText }]}>Undo</Text>
          </Pressable>
          <Pressable
            testID="email-undo-dismiss"
            onPress={() => setUndoBanner(null)}
            hitSlop={8}
            accessibilityRole="button"
            accessibilityLabel="Dismiss notice"
          >
            <X size={15} color={colors.textMuted} />
          </Pressable>
        </View>
      ) : null}
    </View>
  );

  const emptyDetail = (
    <View testID="email-empty-detail" style={[styles.emptyState, { padding: spacing.xxl }]}>
      <Mail size={26} color={colors.textMuted} strokeWidth={1.6} />
      <Text style={[typography.bodyMedium, { color: colors.textPrimary }]}>
        Select a conversation
      </Text>
      <Text style={[typography.secondary, styles.emptyCopy, { color: colors.textSecondary }]}>
        Choose a thread from the list to read its messages.
      </Text>
    </View>
  );

  const detailPane = selectedThread ? (
    <EmailThreadView
      key={selectedThread.id}
      thread={selectedThread}
      onToggleStar={handleToggleStar}
      onToggleRead={handleToggleRead}
      onArchiveToggle={handleArchiveToggle}
      onSendReply={handleSendReply}
    />
  ) : (
    emptyDetail
  );

  return (
    <TwoPaneLayout
      testID="email-screen"
      listPane={listPane}
      detailPane={detailPane}
      emptyDetail={emptyDetail}
      hasSelection={Boolean(selectedThread)}
      isDetailOpen={detailOpen}
      onBack={() => setDetailOpen(false)}
      backLabel="Back to inbox"
    />
  );
}

const styles = StyleSheet.create({
  listPaneWrap: {
    flex: 1,
    minHeight: 0,
    minWidth: 0,
    position: 'relative',
  },
  emptyState: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
  },
  emptyCopy: {
    textAlign: 'center',
  },
  resetButton: {
    marginTop: 6,
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderWidth: 1,
  },
  undoBanner: {
    position: 'absolute',
    left: 0,
    right: 0,
    bottom: 0,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    borderWidth: 1,
    paddingHorizontal: 12,
    paddingVertical: 10,
  },
  undoLabel: {
    flex: 1,
  },
  undoAction: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingHorizontal: 9,
    paddingVertical: 5,
  },
});
