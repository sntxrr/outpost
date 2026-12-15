import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { recordRecentItem } from '../shell/recent-items';
import { useMailMessage, useUpdateMailMessageRead, type MailFolder } from './api';
import { useCompose } from './compose/store';
import type { ListRow } from './mail-list-rows';

const SHORT_PAUSE_READ_DELAY_MS = 1500;

interface UseMailReadingOptions {
  userID: string;
  initialSelectedMessageID: string | null;
  openMessageID: string | undefined;
  onMessageOpened: () => void;
  visibleRows: ListRow[];
  folders: MailFolder[];
  grouping: boolean;
  markReadDelay: 'immediate' | 'short_pause' | 'manual';
  defaultViewKey: string | null;
}

export function useMailReading({
  userID,
  initialSelectedMessageID,
  openMessageID,
  onMessageOpened,
  visibleRows,
  folders,
  grouping,
  markReadDelay,
  defaultViewKey,
}: UseMailReadingOptions) {
  const [selectedMessageID, setSelectedMessageID] = useState<string | null>(() => initialSelectedMessageID);
  // A message opened from search or a link stays open when it leaves the
  // results, as when reading it takes it out of is:unread.
  const [pinnedMessageID, setPinnedMessageID] = useState<string | null>(null);
  const [focusedMessage, setFocusedMessage] = useState<{
    messageID: string;
    threadID: string | null;
    inTrash: boolean;
  } | null>(null);
  const [selectionSeq, setSelectionSeq] = useState(0);
  // A message the User did not pick (the next one after Archive, or one
  // reached with j/k) stays unread until they act on it in the reader.
  const [openedPassively, setOpenedPassively] = useState(false);
  const [sourceTarget, setSourceTarget] = useState<{ messageID: string; subject: string } | null>(null);
  const sourceOpen = sourceTarget !== null;

  // The default view can change by itself, as when a single account's Inbox
  // appears after its first sync. Keep what the User is reading open across
  // that switch, so the reader and a reply being written there stay put.
  const [shownDefaultView, setShownDefaultView] = useState(defaultViewKey);
  if (defaultViewKey !== shownDefaultView) {
    setShownDefaultView(defaultViewKey);
    if (shownDefaultView !== null && defaultViewKey !== null && selectedMessageID !== null) {
      setPinnedMessageID(selectedMessageID);
    }
  }

  const updateRead = useUpdateMailMessageRead(userID);
  const selectedMessageIDRef = useRef(selectedMessageID);
  selectedMessageIDRef.current = selectedMessageID;

  // A Command Palette result or Task email link opens its message through ?message=.
  useEffect(() => {
    if (!openMessageID) return;
    setSelectedMessageID(openMessageID);
    setPinnedMessageID(openMessageID);
    setFocusedMessage(
      openMessageID.startsWith('msg_')
        ? { messageID: openMessageID, threadID: null, inTrash: false }
        : null,
    );
    setSelectionSeq((n) => n + 1);
    setOpenedPassively(false);
    setSourceTarget(null);
    onMessageOpened();
  }, [openMessageID, onMessageOpened]);

  // Nothing opens on arrival: the reader says "Select a message" until the
  // User picks one, so landing in Mail never marks anything read.

  // If the selected message disappears from the current view (e.g., switched folders), clear or reselect.
  const selectedSummary: Pick<ListRow, 'id'> | null = useMemo(
    () =>
      visibleRows.find((row) => row.id === selectedMessageID) ??
      (selectedMessageID !== null && selectedMessageID === pinnedMessageID ? { id: selectedMessageID } : null),
    [visibleRows, selectedMessageID, pinnedMessageID],
  );
  // A conversation row opens the conversation reader, which loads its own
  // messages; a message row or search result opens the message reader.
  const readingConversation = selectedSummary?.id.startsWith('thr_') ?? false;

  const activeMessageQuery = useMailMessage(userID, readingConversation ? null : (selectedSummary?.id ?? null));
  const activeMessage = activeMessageQuery.data ?? null;

  // When conversation grouping is enabled and a ?message=msg_... link arrives
  // (e.g. from a Task's email link), open its full conversation scrolled to
  // that specific message (Story 65, ADR-0030).
  useEffect(() => {
    if (!grouping || !focusedMessage || focusedMessage.threadID) return;
    if (!activeMessage || activeMessage.id !== focusedMessage.messageID) return;
    if (!activeMessage.thread_id || !activeMessage.thread_id.startsWith('thr_')) return;
    const msgFolderRole = folders.find((f) => f.id === activeMessage.folder_id)?.role;
    const inTrash = msgFolderRole === 'trash' || msgFolderRole === 'spam';
    setFocusedMessage({
      messageID: activeMessage.id,
      threadID: activeMessage.thread_id,
      inTrash,
    });
    setSelectedMessageID(activeMessage.thread_id);
    setPinnedMessageID(activeMessage.thread_id);
  }, [activeMessage, focusedMessage, folders, grouping]);

  // Clear focused link state as soon as the User moves to any other conversation or closes the reader.
  useEffect(() => {
    if (!focusedMessage) return;
    if (selectedMessageID !== focusedMessage.messageID && selectedMessageID !== focusedMessage.threadID) {
      setFocusedMessage(null);
    }
  }, [focusedMessage, selectedMessageID]);

  const activeFocusMessageID =
    focusedMessage &&
    (selectedSummary?.id === focusedMessage.threadID || selectedSummary?.id === focusedMessage.messageID)
      ? focusedMessage.messageID
      : null;
  const focusMessageInTrash = Boolean(activeFocusMessageID && focusedMessage?.inTrash);

  useEffect(() => {
    if (!activeMessage) return;
    recordRecentItem(userID, {
      kind: 'email',
      id: activeMessage.id,
      title: activeMessage.subject || '(No subject)',
      subtitle: activeMessage.from?.name || activeMessage.from?.address || undefined,
    });
  }, [activeMessage?.from?.address, activeMessage?.from?.name, activeMessage?.id, activeMessage?.subject, userID]);

  // Track whether the user manually marked the current selection unread so auto-read doesn't override it.
  const manualUnreadKeyRef = useRef<string | null>(null);
  const autoMarkedKeyRef = useRef<string | null>(null);
  const activeMessageID = activeMessage?.id ?? null;
  const activeMessageIsRead = activeMessage?.is_read ?? true;
  const updateReadMutate = updateRead.mutate;

  // Replying to or forwarding the open message counts as acting on it.
  const replyThreadID = useCompose((s) => s.session?.seed.reply?.threadID ?? null);
  const readArmed = !openedPassively || (selectedSummary !== null && replyThreadID === selectedSummary.id);

  useEffect(() => {
    if (!activeMessageID || activeMessageIsRead) return;
    if (markReadDelay === 'manual' || !readArmed) return;

    const key = `${activeMessageID}:${selectionSeq}`;
    if (manualUnreadKeyRef.current === key || autoMarkedKeyRef.current === key) return;

    if (markReadDelay === 'immediate') {
      autoMarkedKeyRef.current = key;
      updateReadMutate({ id: activeMessageID, isRead: true });
      return;
    }

    const timer = window.setTimeout(() => {
      if (manualUnreadKeyRef.current === key) return;
      autoMarkedKeyRef.current = key;
      updateReadMutate({ id: activeMessageID, isRead: true });
    }, SHORT_PAUSE_READ_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, [activeMessageID, activeMessageIsRead, markReadDelay, readArmed, selectionSeq, updateReadMutate]);

  /** Opens a message. A passive open (j/k) leaves it unread until the User acts on it. */
  function handleSelectMessage(id: string | null, passive = false) {
    setSelectedMessageID(id);
    setSelectionSeq((n) => n + 1);
    setOpenedPassively(passive);
    setSourceTarget(null);
  }

  const closeReader = useCallback((bumpSeq = false) => {
    setSelectedMessageID(null);
    if (bumpSeq) setSelectionSeq((n) => n + 1);
    setSourceTarget(null);
  }, []);

  function openSource(target: { messageID: string; subject: string }) {
    setSourceTarget(target);
  }

  function closeSource() {
    setSourceTarget(null);
  }

  /** A click, tap or scroll inside the reader means the User is reading. */
  function armRead() {
    if (openedPassively) setOpenedPassively(false);
  }

  function handleToggleRead() {
    if (!activeMessage) return;
    const nextRead = !activeMessage.is_read;
    const key = `${activeMessage.id}:${selectionSeq}`;
    if (!nextRead) {
      manualUnreadKeyRef.current = key;
    } else {
      manualUnreadKeyRef.current = null;
      autoMarkedKeyRef.current = key;
    }
    updateRead.mutate({ id: activeMessage.id, isRead: nextRead });
  }

  return {
    selectedMessageID,
    selectedMessageIDRef,
    pinnedMessageID,
    setPinnedMessageID,
    selectionSeq,
    sourceOpen,
    sourceTarget,
    openSource,
    closeSource,
    selectedSummary,
    readingConversation,
    activeMessageQuery,
    activeMessage,
    activeFocusMessageID,
    focusMessageInTrash,
    readArmed,
    updateReadPending: updateRead.isPending,
    handleSelectMessage,
    closeReader,
    armRead,
    handleToggleRead,
  };
}

export type MailReadingController = ReturnType<typeof useMailReading>;
