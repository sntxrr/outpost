import { CalendarPlus, ChevronsDownUp, ChevronsUpDown, Paperclip, Pencil, Pin, Star, Trash2 } from 'lucide-react';
import { useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from 'react';
import { apiClient } from '../api/client';
import { requireData } from '../api/result';
import type { components } from '../api/schema';
import { IconButton } from '../components/ui/icon-button';
import { useDateTimePreferences } from '../lib/date-time';
import {
  mailFoldersKey,
  useMailConversation,
  useMailMessage,
  useUpdateMailMessagesRead,
  type MailAccount,
  type MailConversationMessage,
  type MailFolder,
} from './api';
import { useAddMailToCalendar } from './add-to-calendar';
import { MailAttachments } from './attachments';
import { MailBackButton } from './back-button';
import { PillarBar } from '../shell/pillar-frame';
import { recordRecentItem } from '../shell/recent-items';
import { useReportOpenNotificationTarget } from '../notifications/web-push';
import { AddToTasksMenu } from '../tasks/add-to-tasks';
import { LinkedTasksList } from '../tasks/linked-tasks';
import { MailFollowUpControl, type FollowUpControlHandle } from './follow-up-control';
import {
  followUpOwnerMessageID,
  isSentMessageEligibleForFollowUp,
  newestEligibleSentMessageID,
  type MailActiveFollowUp,
} from './follow-ups-api';
import { MessageRecipients, SenderAddress } from './message-header';
import { getDraft } from './compose/drafts';
import { InlineReply, MessageReplyButtons, ReplyShortcuts, useInlineHost, useInlineReplyFor, type ReplySource } from './compose/reply';
import { reopenDraft, useCompose } from './compose/store';
import { discardMailDrafts } from './drafts/drafts';
import { formatAddressDisplay, formatFullDate, formatShortDate, senderInitial } from './format';
import { MailHTMLBody } from './html-body';
import { MailInvitation } from './invitation';
import { printReader } from './thread-bar';
import { MailUnsubscribeControl, MailUnsubscribedBanner } from './unsubscribe';
import './conversation-reader.css';
import './draft-card.css';

type MailThreadDraft = components['schemas']['MailThreadDraftResource'];

function draftErrorText(error: unknown) {
  return error instanceof Error ? error.message : 'Something went wrong. Try again.';
}

function formatDraftRecipients(draft: MailThreadDraft): string {
  const parts: string[] = [];
  const to = (draft.to ?? []).map((addr) => formatAddressDisplay(addr)).filter(Boolean);
  const cc = (draft.cc ?? []).map((addr) => formatAddressDisplay(addr)).filter(Boolean);
  if (to.length > 0) parts.push(`To: ${to.join(', ')}`);
  if (cc.length > 0) parts.push(`Cc: ${cc.join(', ')}`);
  return parts.length > 0 ? parts.join(' · ') : '(No recipients)';
}

function draftSourceLabel(kind: MailThreadDraft['source_kind']): string | null {
  switch (kind) {
    case 'forward':
      return 'Forward';
    case 'reply_all':
      return 'Reply all';
    case 'reply':
      return 'Reply';
    default:
      return null;
  }
}

export interface ThreadDraftCardsProps {
  userID: string;
  threadID: string;
  /** Inline composer host key (thr_... in conversation mode, msg_... in flat mode). */
  inlineHostID: string;
  activeMessageID?: string | null;
  drafts: readonly MailThreadDraft[];
}

/**
 * Renders deduplicated saved drafts linked to a conversation (local drf_... and
 * unowned remote msg_... drafts) with Resume editing and Discard actions.
 * Shared by ConversationReader (grouped mode) and MailReadingPane (flat mode).
 */
export function ThreadDraftCards({
  userID,
  threadID,
  inlineHostID,
  activeMessageID,
  drafts,
}: ThreadDraftCardsProps) {
  const dateTimePrefs = useDateTimePreferences(userID);
  const queryClient = useQueryClient();
  const [busyDraftID, setBusyDraftID] = useState<string | null>(null);
  const busyDraftRef = useRef<string | null>(null);
  const [draftErrors, setDraftErrors] = useState<Record<string, string>>({});
  const [promotedDraftIDs, setPromotedDraftIDs] = useState<Record<string, string>>({});

  // Hide a draft card while any compose session (inline or docked) is actively
  // editing that draft so the same draft never appears twice on screen.
  const openDraftID = useCompose((s) =>
    s.session ? (s.activeDraftID ?? s.session.seed.draft?.id ?? null) : null,
  );
  const openSourceDraftMsgID = useCompose((s) =>
    s.session ? (s.session.seed.sourceDraftMessageID ?? null) : null,
  );
  const visibleDrafts = useMemo(
    () =>
      drafts.filter((d) => {
        if (openDraftID && (d.id === openDraftID || promotedDraftIDs[d.id] === openDraftID)) {
          return false;
        }
        if (openSourceDraftMsgID && d.id === openSourceDraftMsgID) return false;
        return true;
      }),
    [drafts, openDraftID, openSourceDraftMsgID, promotedDraftIDs],
  );

  const invalidateDraftQueries = useCallback(() => {
    void queryClient.invalidateQueries({ queryKey: ['mail', userID, 'conversation', threadID] });
    void queryClient.invalidateQueries({ queryKey: ['mail', userID, 'conversations'] });
    void queryClient.invalidateQueries({ queryKey: ['mail', userID, 'messages'] });
    if (activeMessageID) {
      void queryClient.invalidateQueries({ queryKey: ['mail', userID, 'message', activeMessageID] });
    }
    void queryClient.invalidateQueries({ queryKey: ['mail', userID, 'drafts-view'] });
    void queryClient.invalidateQueries({ queryKey: mailFoldersKey(userID) });
    void queryClient.invalidateQueries({ queryKey: ['mail', userID, 'search'] });
  }, [activeMessageID, queryClient, threadID, userID]);

  const handleResumeDraft = useCallback(
    async (draft: MailThreadDraft) => {
      if (busyDraftRef.current !== null) return;
      busyDraftRef.current = draft.id;
      setBusyDraftID(draft.id);
      setDraftErrors((prev) => {
        if (!(draft.id in prev)) return prev;
        const next = { ...prev };
        delete next[draft.id];
        return next;
      });
      try {
        if (draft.kind === 'draft') {
          const full = await getDraft(draft.id);
          await reopenDraft(full, { placement: 'inline', threadID: inlineHostID });
        } else {
          const promoted = requireData(
            await apiClient.POST('/api/v1/mail/messages/{id}/draft', {
              params: { path: { id: draft.id } },
            }),
          );
          setPromotedDraftIDs((prev) => ({ ...prev, [draft.id]: promoted.id }));
          await reopenDraft(promoted, { placement: 'inline', threadID: inlineHostID });
          invalidateDraftQueries();
        }
      } catch (err) {
        setDraftErrors((prev) => ({ ...prev, [draft.id]: draftErrorText(err) }));
      } finally {
        if (busyDraftRef.current === draft.id) busyDraftRef.current = null;
        setBusyDraftID((cur) => (cur === draft.id ? null : cur));
      }
    },
    [inlineHostID, invalidateDraftQueries],
  );

  const handleDiscardDraft = useCallback(
    async (draft: MailThreadDraft) => {
      if (busyDraftRef.current !== null) return;
      busyDraftRef.current = draft.id;
      setBusyDraftID(draft.id);
      setDraftErrors((prev) => {
        if (!(draft.id in prev)) return prev;
        const next = { ...prev };
        delete next[draft.id];
        return next;
      });
      try {
        await discardMailDrafts(draft.kind === 'draft' ? { draftIDs: [draft.id] } : { messageIDs: [draft.id] });
        invalidateDraftQueries();
      } catch (err) {
        setDraftErrors((prev) => ({ ...prev, [draft.id]: draftErrorText(err) }));
      } finally {
        if (busyDraftRef.current === draft.id) busyDraftRef.current = null;
        setBusyDraftID((cur) => (cur === draft.id ? null : cur));
      }
    },
    [invalidateDraftQueries],
  );

  if (visibleDrafts.length === 0) return null;

  return (
    <section className="mail-thread-drafts" aria-label="Saved drafts">
      <ul className="mail-thread-draft-list">
        {visibleDrafts.map((draft) => {
          const isBusy = busyDraftID === draft.id;
          const kindLabel = draftSourceLabel(draft.source_kind);
          const error = draftErrors[draft.id];
          return (
            <li key={draft.id}>
              <article
                className="mail-draft-card"
                data-testid="mail-thread-draft-card"
                data-draft-id={draft.id}
                data-draft-kind={draft.kind}
              >
                <div className="mail-draft-card-header">
                  <span className="mail-draft-badge">Draft</span>
                  {kindLabel && <span className="mail-draft-kind">{kindLabel}</span>}
                  <span className="mail-draft-recipients">{formatDraftRecipients(draft)}</span>
                  <time
                    className="mail-draft-time"
                    dateTime={draft.updated_at}
                    title={formatFullDate(draft.updated_at, dateTimePrefs)}
                  >
                    {formatShortDate(draft.updated_at, dateTimePrefs)}
                  </time>
                </div>
                <p className="mail-draft-snippet">{draft.snippet || '(Empty draft)'}</p>
                {error && (
                  <p className="mail-draft-error" role="alert">
                    {error}
                  </p>
                )}
                <div className="mail-draft-card-actions">
                  <button
                    type="button"
                    className="secondary-button mail-draft-action-btn"
                    disabled={isBusy}
                    onClick={() => void handleResumeDraft(draft)}
                  >
                    <Pencil size={13} aria-hidden="true" />
                    <span>Resume editing</span>
                  </button>
                  <button
                    type="button"
                    className="secondary-button mail-draft-action-btn mail-draft-discard-btn"
                    disabled={isBusy}
                    onClick={() => void handleDiscardDraft(draft)}
                  >
                    <Trash2 size={13} aria-hidden="true" />
                    <span>Discard</span>
                  </button>
                </div>
              </article>
            </li>
          );
        })}
      </ul>
    </section>
  );
}

const SHORT_PAUSE_READ_DELAY_MS = 1500;

export type MarkReadDelay = 'short_pause' | 'immediate' | 'manual';

export interface ConversationBarContext {
  /** The conversation's messages, newest first: Reply answers the newest. */
  messages: readonly MailConversationMessage[];
  /** The specific message targeted by toolbar actions like "Add to Tasks". */
  targetMessage: MailConversationMessage | null;
  /** Some message in the conversation is pinned, once loaded. */
  pinned?: boolean;
  /** Some message in the conversation is unread. */
  unread: boolean;
  onToggleRead: () => void;
  onViewSource: () => void;
  onPrint: () => void;
}

interface ConversationReaderProps {
  userID: string;
  threadID: string;
  /** Optional message ID to expand and scroll into view (e.g. from a Task email link). */
  focusMessageID?: string | null;
  /** Show messages whose only copies are in Trash or Spam (the User is looking at Trash or Spam). */
  includeTrash: boolean;
  /** True when browsing a Sent folder or unified Sent view, so standalone sent messages render plainly. */
  inSentView?: boolean;
  /** Changes each time the User opens a conversation, so reopening one marks it read again. */
  selectionSeq: number;
  markReadDelay: MarkReadDelay;
  /** False while the conversation was opened for the User (after Archive, or by j/k) and they have not acted on it yet. */
  readArmed: boolean;
  accountsByID: Map<string, MailAccount>;
  folders: readonly MailFolder[];
  zone: string;
  showAccount: boolean;
  /** Shortcut key binding for Follow up (`h` by default), shown in the clock tooltip. */
  followUpShortcut?: string;
  /** Attached to the target sent message's follow-up trigger so the `h` shortcut opens it. */
  followUpControlRef?: RefObject<FollowUpControlHandle | null>;
  /**
   * The conversation's toolbar, given this reader's read state and toggle
   * and a way to open the source.
   */
  bar?: (reader: ConversationBarContext) => ReactNode;
  /** Optional Pillar bar lead (sidebar toggle + title) when the reader is the sole visible pane. */
  lead?: ReactNode;
  /** True while a surface-wide selection bar temporarily replaces the reader header. */
  barReplaced?: boolean;
  /** Set to this reader's read toggle, so the U shortcut does what its button does. */
  toggleReadRef?: RefObject<(() => void) | null>;
  onBack: () => void;
  /** The list Back returns to, by name. */
  backTo: string;
  /** Opens the shared Original message source dialog for the given message. */
  onOpenSource: (target: { messageID: string; subject: string }) => void;
  /** When true, prints this conversation as soon as its messages finish loading. */
  printWhenReady?: boolean;
  onPrintHandled?: () => void;
}

/**
 * The reading pane for one conversation: newest message on top, the newest and
 * unread messages open, older read messages collapsed to one line each.
 */
export function ConversationReader({
  userID,
  threadID,
  focusMessageID,
  includeTrash,
  inSentView = false,
  selectionSeq,
  markReadDelay,
  readArmed,
  accountsByID,
  folders,
  zone,
  showAccount,
  followUpShortcut,
  followUpControlRef,
  bar,
  lead,
  barReplaced,
  toggleReadRef,
  onBack,
  backTo,
  onOpenSource,
  printWhenReady,
  onPrintHandled,
}: ConversationReaderProps) {
  const conversationQuery = useMailConversation(userID, threadID, includeTrash);
  useReportOpenNotificationTarget(threadID);
  const updateRead = useUpdateMailMessagesRead(userID);
  const conversation = conversationQuery.data ?? null;
  const messages = useMemo(() => conversation?.messages ?? [], [conversation]);
  const drafts = useMemo(() => conversation?.drafts ?? [], [conversation]);
  const newest = messages[0] ?? null;
  const messageIDs = useMemo(() => messages.map((m) => m.id), [messages]);
  const focusedMessage = useMemo(() => {
    if (!focusMessageID) return null;
    return (
      messages.find((m) => m.id === focusMessageID || (m.copy_ids ?? []).includes(focusMessageID)) ??
      null
    );
  }, [focusMessageID, messages]);
  const [activeMessageID, setActiveMessageID] = useState<string | null>(null);
  const targetMessage = useMemo(() => {
    if (activeMessageID) {
      const match = messages.find((m) => m.id === activeMessageID);
      if (match) return match;
    }
    return focusedMessage ?? newest;
  }, [activeMessageID, focusedMessage, messages, newest]);

  const listRef = useRef<HTMLOListElement>(null);
  const scrolledFocusKeyRef = useRef<string | null>(null);

  useEffect(() => {
    const recorded = focusedMessage ?? newest;
    if (!recorded) return;
    recordRecentItem(userID, {
      kind: 'email',
      id: recorded.id,
      title: recorded.subject || '(No subject)',
      subtitle: recorded.from?.name || recorded.from?.address || undefined,
    });
  }, [focusedMessage, newest, userID]);

  // A reply sits right below the message it answers, so both stay in view.
  useInlineHost(threadID);
  const replyFor = useInlineReplyFor(threadID);
  const replyIndex = replyFor === null
    ? -1
    : messages.findIndex((m) => m.id === replyFor || (m.copy_ids ?? []).includes(replyFor));

  // Which messages are open. A message seen for the first time opens when it
  // is the newest, unread, or explicitly targeted by an email link; after that
  // only the User opens or closes it.
  const [openIDs, setOpenIDs] = useState<Record<string, boolean>>({});
  useEffect(() => {
    setOpenIDs((prev) => {
      let next: Record<string, boolean> | null = null;
      messages.forEach((m, i) => {
        const isTarget = focusedMessage?.id === m.id;
        if (m.id in prev) {
          if (isTarget && !prev[m.id]) {
            next ??= { ...prev };
            next[m.id] = true;
          }
          return;
        }
        next ??= { ...prev };
        next[m.id] = i === 0 || !m.is_read || isTarget;
      });
      return next ?? prev;
    });
  }, [focusedMessage?.id, messages]);

  useEffect(() => {
    if (!focusedMessage) return;
    const key = `${focusedMessage.id}:${selectionSeq}`;
    if (scrolledFocusKeyRef.current === key) return;
    const container = listRef.current;
    if (!container) return;
    const el = container.querySelector<HTMLElement>(`[data-message-id="${CSS.escape(focusedMessage.id)}"]`);
    if (!el) return;
    scrolledFocusKeyRef.current = key;
    setActiveMessageID(focusedMessage.id);
    const reducedMotion =
      typeof window !== 'undefined' &&
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    requestAnimationFrame(() => {
      el.scrollIntoView({ block: 'start', behavior: reducedMotion ? 'auto' : 'smooth' });
    });
  }, [focusedMessage, openIDs, selectionSeq]);
  const allOpen = messages.length > 0 && messages.every((m) => openIDs[m.id]);

  const unreadCopyIDs = useMemo(
    () => messages.filter((m) => !m.is_read).flatMap((m) => m.copy_ids ?? [m.id]),
    [messages],
  );
  const anyUnread = unreadCopyIDs.length > 0;

  // Opening a conversation marks it read after the User's delay, unless they
  // mark it unread first.
  const manualUnreadKeyRef = useRef<string | null>(null);
  const autoMarkedKeyRef = useRef<string | null>(null);
  const markKey = `${threadID}:${selectionSeq}`;
  const mutateRead = updateRead.mutate;
  useEffect(() => {
    if (!anyUnread || markReadDelay === 'manual' || !readArmed) return;
    if (manualUnreadKeyRef.current === markKey || autoMarkedKeyRef.current === markKey) return;
    const mark = () => {
      autoMarkedKeyRef.current = markKey;
      mutateRead({ ids: unreadCopyIDs, isRead: true });
    };
    if (markReadDelay === 'immediate') {
      mark();
      return;
    }
    const timer = window.setTimeout(() => {
      if (manualUnreadKeyRef.current !== markKey) mark();
    }, SHORT_PAUSE_READ_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, [anyUnread, markKey, markReadDelay, mutateRead, readArmed, unreadCopyIDs]);

  function handleToggleRead() {
    if (!newest) return;
    if (anyUnread) {
      manualUnreadKeyRef.current = null;
      autoMarkedKeyRef.current = markKey;
      updateRead.mutate({ ids: unreadCopyIDs, isRead: true });
    } else {
      // Marking a conversation unread marks its newest message unread.
      manualUnreadKeyRef.current = markKey;
      updateRead.mutate({ ids: newest.copy_ids ?? [newest.id], isRead: false });
    }
  }

  useEffect(() => {
    if (!toggleReadRef) return;
    toggleReadRef.current = handleToggleRead;
    return () => {
      toggleReadRef.current = null;
    };
  });

  function setAll(open: boolean) {
    setOpenIDs(Object.fromEntries(messages.map((m) => [m.id, open])));
  }

  useEffect(() => {
    if (!printWhenReady || conversationQuery.isPending || !conversation || messages.length === 0) return;
    const frame = requestAnimationFrame(() => {
      onPrintHandled?.();
      printReader();
    });
    return () => cancelAnimationFrame(frame);
  }, [printWhenReady, conversationQuery.isPending, conversation, messages.length, onPrintHandled]);

  const account = conversation ? accountsByID.get(conversation.account_id) : undefined;
  const folderRolesByID = useMemo(() => new Map(folders.map((f) => [f.id, f.role ?? ''])), [folders]);
  const activeFollowUp = conversation?.follow_up ?? null;
  const followUpOwnerID = useMemo(
    () => followUpOwnerMessageID(messages, activeFollowUp),
    [messages, activeFollowUp],
  );
  const followUpTargetMessageID = useMemo(() => {
    const isEligible = (msgID: string | null | undefined) => {
      if (!msgID) return false;
      const msg = messages.find((m) => m.id === msgID);
      if (!msg) return false;
      return isSentMessageEligibleForFollowUp({
        isDraft: msg.is_draft,
        isSent: msg.is_sent,
        folderRole: folderRolesByID.get(msg.folder_id),
      });
    };
    const isEligibleOpen = (msgID: string | null | undefined) => Boolean(msgID && openIDs[msgID] && isEligible(msgID));
    if (isEligibleOpen(activeMessageID)) return activeMessageID;
    if (isEligibleOpen(focusedMessage?.id)) return focusedMessage!.id;
    if (isEligibleOpen(followUpOwnerID)) return followUpOwnerID;
    if (isEligibleOpen(newest?.id)) return newest!.id;
    // Fall back to a collapsed eligible sent message (e.g. older sent message
    // in a thread) so pressing `h` expands it and opens its follow-up menu.
    if (isEligible(followUpOwnerID)) return followUpOwnerID;
    return newestEligibleSentMessageID(messages, folderRolesByID);
  }, [activeMessageID, focusedMessage, followUpOwnerID, folderRolesByID, messages, newest, openIDs]);

  const innerFollowUpControlRef = useRef<FollowUpControlHandle | null>(null);
  const pendingFollowUpOpenIDRef = useRef<string | null>(null);
  const openTargetFollowUp = useCallback(() => {
    if (!followUpTargetMessageID) return;
    if (openIDs[followUpTargetMessageID] && innerFollowUpControlRef.current) {
      innerFollowUpControlRef.current.open();
      return;
    }
    pendingFollowUpOpenIDRef.current = followUpTargetMessageID;
    setActiveMessageID(followUpTargetMessageID);
    setOpenIDs((prev) => (prev[followUpTargetMessageID] ? prev : { ...prev, [followUpTargetMessageID]: true }));
  }, [followUpTargetMessageID, openIDs]);

  useEffect(() => {
    if (!followUpControlRef) return;
    followUpControlRef.current = followUpTargetMessageID ? { open: openTargetFollowUp } : null;
    return () => {
      followUpControlRef.current = null;
    };
  }, [followUpControlRef, followUpTargetMessageID, openTargetFollowUp]);

  const attachInnerFollowUpRef = useCallback((handle: FollowUpControlHandle | null) => {
    innerFollowUpControlRef.current = handle;
    if (handle && pendingFollowUpOpenIDRef.current && pendingFollowUpOpenIDRef.current === followUpTargetMessageID) {
      pendingFollowUpOpenIDRef.current = null;
      handle.open();
    }
  }, [followUpTargetMessageID]);

  return (
    <article className="mail-reader">
      <PillarBar className="mail-reader-toolbar" replaced={barReplaced}>
        {lead}
        <MailBackButton to={backTo} onClick={onBack} />
        {bar?.({
          messages,
          targetMessage,
          pinned: conversation ? messages.some((m) => m.is_pinned) : undefined,
          unread: anyUnread || !newest,
          onToggleRead: handleToggleRead,
          onViewSource: () => {
            if (newest) onOpenSource({ messageID: newest.id, subject: newest.subject });
          },
          onPrint: printReader,
        })}
        <ReplyShortcuts userID={userID} threadID={threadID} messages={messages} />
      </PillarBar>

      {conversationQuery.isPending ? (
        <div className="mail-reader-empty" role="status">
          <p className="muted">Loading conversation…</p>
        </div>
      ) : conversationQuery.isError || !conversation || (messages.length === 0 && drafts.length === 0) ? (
        <div className="mail-reader-empty" role="alert">
          <p className="inline-error">Could not load this conversation.</p>
        </div>
      ) : (
        <div className="mail-reader-body">
          <header className="mail-conversation-header">
            <div className="mail-subject-row">
              <h2 className="mail-message-subject">{conversation.subject || '(No subject)'}</h2>
              {showAccount && account && (
                <span className="mail-account-pill">
                  <span className="mail-account-dot" style={{ background: account.color }} aria-hidden="true" />
                  <span>{account.name}</span>
                </span>
              )}
            </div>
            {messages.length > 1 && (
              <div className="mail-conversation-bar">
                <span className="mail-conversation-count">{messages.length} messages</span>
                <button
                  type="button"
                  className="secondary-button mail-toolbar-btn"
                  aria-expanded={allOpen}
                  onClick={() => setAll(!allOpen)}
                >
                  {allOpen ? (
                    <>
                      <ChevronsDownUp size={14} aria-hidden="true" />
                      <span>Collapse all</span>
                    </>
                  ) : (
                    <>
                      <ChevronsUpDown size={14} aria-hidden="true" />
                      <span>Expand all</span>
                    </>
                  )}
                </button>
              </div>
            )}
            <LinkedTasksList
              userID={userID}
              kind="email"
              targetIDs={messageIDs}
              compact
              testID="mail-linked-tasks"
            />
          </header>

          {replyFor !== null && replyIndex < 0 && <InlineReply userID={userID} threadID={threadID} />}

          <ThreadDraftCards userID={userID} threadID={threadID} inlineHostID={threadID} drafts={drafts} />

          <ol ref={listRef} className="mail-conversation" aria-label="Messages, newest first">
            {messages.map((m, index) => {
              const folderRole = folderRolesByID.get(m.folder_id);
              const canFollowUp = isSentMessageEligibleForFollowUp({
                isDraft: m.is_draft,
                isSent: m.is_sent,
                folderRole,
              });
              const messageFollowUp =
                canFollowUp && activeFollowUp && followUpOwnerID === m.id ? activeFollowUp : null;
              return (
                <li key={m.id}>
                  {index === replyIndex && <InlineReply userID={userID} threadID={threadID} />}
                  <ConversationMessage
                    userID={userID}
                    threadID={threadID}
                    message={m}
                    showSentStyling={Boolean(m.is_sent) && (messages.length >= 2 || !inSentView)}
                    canFollowUp={canFollowUp}
                    followUp={messageFollowUp}
                    zone={zone}
                    followUpShortcut={followUpShortcut}
                    followUpControlRef={followUpTargetMessageID === m.id ? attachInnerFollowUpRef : undefined}
                    focused={focusedMessage?.id === m.id}
                    open={!!openIDs[m.id]}
                    onToggle={(open) => {
                      if (Boolean(openIDs[m.id]) === open) return;
                      if (open) setActiveMessageID(m.id);
                      setOpenIDs((prev) => (prev[m.id] === open ? prev : { ...prev, [m.id]: open }));
                    }}
                  />
                </li>
              );
            })}
          </ol>
        </div>
      )}
    </article>
  );
}

function ConversationMessage({
  userID,
  threadID,
  message,
  showSentStyling,
  canFollowUp,
  followUp,
  zone,
  followUpShortcut,
  followUpControlRef,
  focused,
  open,
  onToggle,
}: {
  userID: string;
  threadID: string;
  message: MailConversationMessage;
  showSentStyling: boolean;
  canFollowUp: boolean;
  followUp: MailActiveFollowUp | null;
  zone: string;
  followUpShortcut?: string;
  followUpControlRef?: (handle: FollowUpControlHandle | null) => void;
  focused?: boolean;
  open: boolean;
  onToggle: (open: boolean) => void;
}) {
  const dateTimePrefs = useDateTimePreferences(userID);
  const when = message.sent_at || message.received_at;
  return (
    <details
      className="mail-conversation-message"
      data-message-id={message.id}
      data-unread={message.is_read ? 'false' : 'true'}
      data-sent={showSentStyling ? 'true' : undefined}
      data-focused-message={focused ? 'true' : undefined}
      open={open}
      onToggle={(event) => onToggle(event.currentTarget.open)}
    >
      <summary>
        <span className="mail-sender-avatar" aria-hidden="true">
          {senderInitial(message.from)}
        </span>
        <span className="mail-conversation-summary">
          <span className="mail-conversation-from">
            <span className="mail-unread-dot" aria-hidden="true" />
            <strong>{formatAddressDisplay(message.from)}</strong>
            {message.from?.name?.trim() && message.from.address && (
              <SenderAddress address={message.from.address} />
            )}
            {showSentStyling && (
              <span className="mail-sent-pill" data-testid="mail-sent-pill">
                Sent
              </span>
            )}
            {!open && followUp && (
              <span
                className="mail-follow-up-summary-pill"
                data-status={followUp.status}
              >
                {followUp.status === 'due' ? 'Follow-up due' : 'Follow-up'}
              </span>
            )}
          </span>
          {!open && message.snippet && <span className="mail-conversation-snippet">{message.snippet}</span>}
        </span>
        <span className="mail-row-meta">
          {message.is_pinned && <Pin size={13} className="mail-pin-icon" aria-label="Pinned" />}
          {message.is_flagged && <Star size={13} className="mail-flag-icon" aria-label="Starred" />}
          {message.has_attachments && <Paperclip size={13} aria-label="Has attachment" />}
          <time dateTime={when} title={formatFullDate(when, dateTimePrefs)}>
            {formatShortDate(when, dateTimePrefs)}
          </time>
        </span>
      </summary>
      {open && (
        <ConversationMessageBody
          userID={userID}
          messageID={message.id}
          canFollowUp={canFollowUp}
          followUp={followUp}
          zone={zone}
          followUpShortcut={followUpShortcut}
          followUpControlRef={followUpControlRef}
          replies={<MessageReplyButtons userID={userID} threadID={threadID} message={message} />}
        />
      )}
    </details>
  );
}

/** A message's recipients, body and attachments, loaded once the User opens it. */
function ConversationMessageBody({
  userID,
  messageID,
  canFollowUp,
  followUp,
  zone,
  followUpShortcut,
  followUpControlRef,
  replies,
}: {
  userID: string;
  messageID: string;
  canFollowUp: boolean;
  followUp: MailActiveFollowUp | null;
  zone: string;
  followUpShortcut?: string;
  followUpControlRef?: (handle: FollowUpControlHandle | null) => void;
  replies: ReactNode;
}) {
  const query = useMailMessage(userID, messageID);
  const addMailToCalendar = useAddMailToCalendar();
  const message = query.data;
  if (query.isPending) {
    return (
      <div className="mail-conversation-content" role="status">
        <p className="muted">Loading message…</p>
      </div>
    );
  }
  if (query.isError || !message) {
    return (
      <div className="mail-conversation-content" role="alert">
        <p className="inline-error">Could not load this message.</p>
      </div>
    );
  }
  return (
    <div className="mail-conversation-content">
      <div className="mail-message-card-head">
        <MessageRecipients
          userID={userID}
          message={message}
          trailing={<MailUnsubscribeControl userID={userID} message={message} />}
        />
        <div className="mail-message-head-actions">
          {canFollowUp && (
            <MailFollowUpControl
              ref={followUpControlRef}
              userID={userID}
              messageID={message.id}
              followUp={followUp}
              zone={zone}
              shortcut={followUpShortcut}
            />
          )}
          <AddToTasksMenu
            userID={userID}
            target={{ kind: 'email', id: message.id, title: message.subject || '(No subject)' }}
            variant="icon"
            testID={`mail-message-add-to-tasks-${message.id}`}
          />
          {!message.is_draft && (
            <IconButton
              icon={CalendarPlus}
              label="Add to calendar"
              data-testid={`mail-message-add-to-calendar-${message.id}`}
              onClick={() => addMailToCalendar(message)}
            />
          )}
          {replies}
        </div>
      </div>
      <MailInvitation userID={userID} messageID={message.id} />
      <MailUnsubscribedBanner userID={userID} message={message} />

      {message.has_html ? (
        <MailHTMLBody userID={userID} messageID={message.id} subject={message.subject} textBody={message.text_body} />
      ) : message.text_body ? (
        <div className="mail-message-prose" data-testid="mail-message-body">
          {message.text_body}
        </div>
      ) : (
        <div className="mail-message-prose muted" data-testid="mail-message-body">
          (Empty message body)
        </div>
      )}
      <MailAttachments userID={userID} messageID={message.id} attachments={message.attachments} />
    </div>
  );
}
