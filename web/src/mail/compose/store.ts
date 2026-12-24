import { create } from 'zustand';
import { isPhoneViewport } from '../../lib/phone';
import { holdDraftKeeperDiscard, markDraftKeeperDiscarded } from './autosave';
import { fieldsFromDraft, getDraft, type ComposeAttachment, type ComposeInlineImage, type DraftRef, type MailDraft, type MailDraftCalendarInvite, type MailFollowUpSpec } from './drafts';
import { clearAllSessionDismissals, clearSessionDismissals } from './send-check-dismissals';

export type ComposeView = 'docked' | 'minimized' | 'expanded';

// Where the open message shows: the docked sheet in the corner, or inline
// above the message it answers.
export type ComposePlacement = 'docked' | 'inline';

export type ReplyKind = 'reply' | 'reply_all' | 'forward';

// The message a reply or forward answers. The server reads it to set the
// threading headers, so the client never sends them itself.
export interface ReplySource {
  messageID: string;
  kind: ReplyKind;
  // The conversation the reply opens in, while it is inline.
  threadID: string;
}

// What a caller hands the composer when it opens. Reply and forward fill the
// recipients, subject, quoted body and threading headers; a new message
// passes nothing.
export interface ComposeSeed {
  accountID?: string;
  identityID?: string;
  to?: string[];
  cc?: string[];
  bcc?: string[];
  subject?: string;
  bodyHTML?: string;
  // The original message, quoted below the reply until the user quotes it
  // inline or removes it.
  quoteHTML?: string;
  reply?: ReplySource;
  // The default signature seeded by the server for a reply or forward.
  replySignatureID?: string;
  // The files on the message: a forward starts with the original's.
  attachments?: ComposeAttachment[];
  inlineImages?: ComposeInlineImage[];
  plainText?: boolean | null;
  bodyText?: string;
  calendarInvite?: MailDraftCalendarInvite | null;
  followUp?: MailFollowUpSpec | null;
  // When true (e.g. from + New → Meeting invite), opens Compose with the invite
  // strip active using the default local writable calendar and next whole hour.
  startWithInvite?: boolean;
  // The stored draft these fields came from, when reopening one.
  draft?: DraftRef;
  // The synced remote draft message (msg_...) promoted to create `draft`, when
  // opened from the Drafts view.
  sourceDraftMessageID?: string;
  // When true (e.g. external mailto: hand-off), closing without further typing
  // still saves the prefilled draft rather than dropping it as untouched.
  persistOnClose?: boolean;
  // Transient editor selection carried across inline <-> docked remounts so
  // Expand / Shrink / Restore never jump the cursor back to the start.
  editorSelection?: { from: number; to: number };
}

// Where a reply was sent from, so Undo or reopening a failed send puts it
// back in the same place when the user is still on that conversation.
export interface ReplyOrigin {
  placement: ComposePlacement;
  threadID: string;
}

// Inline reply hosts currently on screen, counted per thread/message ID so
// Undo and error reopen put an inline reply back in place only while its
// conversation is still open.
const inlineHosts = new Map<string, number>();

export function registerInlineHost(threadID: string) {
  inlineHosts.set(threadID, (inlineHosts.get(threadID) ?? 0) + 1);
  return () => {
    const next = (inlineHosts.get(threadID) ?? 1) - 1;
    if (next <= 0) inlineHosts.delete(threadID);
    else inlineHosts.set(threadID, next);
  };
}

export function hasInlineHost(threadID: string): boolean {
  return threadID !== '' && (inlineHosts.get(threadID) ?? 0) > 0;
}

export function placementFor(origin?: ReplyOrigin): ComposePlacement {
  return !isPhoneViewport() && origin?.placement === 'inline' && hasInlineHost(origin.threadID)
    ? 'inline'
    : 'docked';
}

/** Phone Compose always fills the viewport and never collapses into a minimized desktop bar. */
export function resolveComposeMinimized(view: ComposeView, isPhone: boolean): boolean {
  return !isPhone && view === 'minimized';
}

// What the send toast shows: a send still on its way to the server (Undo
// pressed now waits for it), an Outbox entry it is following, or a send the
// server never took, with the message to reopen.
// `since` is when the send began in this tab, so the Undo countdown never
// outlasts the server's hold.
export type SendNotice =
  | { kind: 'submitting'; sendID: string; undo: boolean; scheduled?: boolean; origin?: ReplyOrigin }
  | { kind: 'outbox'; outboxID: string; since?: number; origin?: ReplyOrigin }
  | { kind: 'scheduled'; outboxID: string; deliverAt: string; origin?: ReplyOrigin }
  | { kind: 'error'; text: string; seed: ComposeSeed; origin?: ReplyOrigin };

// The sends Undo was pressed on before the server answered. A send checks
// for its own ID, so a newer send's toast never takes back an older one, and
// a toast replaced meanwhile doesn't lose the Undo.
const undoRequested = new Set<string>();

export function requestUndo(sendID: string) {
  undoRequested.add(sendID);
  const notice = useCompose.getState().sending;
  if (notice?.kind === 'submitting' && notice.sendID === sendID) {
    useCompose.getState().setSending({ ...notice, undo: true });
  }
}

// takeUndoRequest reports whether Undo was pressed on this send, and forgets it.
export function takeUndoRequest(sendID: string) {
  return undoRequested.delete(sendID);
}

export interface ComposeSession {
  // Changes every time a new message opens, so the sheet remounts cleanly.
  key: number;
  seed: ComposeSeed;
  placement: ComposePlacement;
  // True when an inline reply/forward moved to the docked sheet, so remounting
  // does not steal focus from whatever the User just clicked.
  movedFromInline?: boolean;
}

export interface DiscardedDraftTargets {
  draftIDs?: readonly string[] | null;
  messageIDs?: readonly string[] | null;
}

interface ComposeState {
  session: ComposeSession | null;
  view: ComposeView;
  /** Custom vertical height (px) for expanded mode within the active session, or null for default. */
  expandedHeight: number | null;
  /** The server draft ID (drf_...) currently backed by the open session, if stored. */
  activeDraftID: string | null;
  /** True while the open compose/reply session holds non-blank draft content. */
  hasDraft: boolean;
  /** True while the open compose/reply session has edits not yet saved to the server. */
  hasUnsavedChanges: boolean;
  // Saves the open message before the next one replaces it. The open sheet
  // registers this; it resolves once the draft is stored.
  flush: (() => Promise<void>) | null;
  // The last send, followed by the toast until it is delivered.
  sending: SendNotice | null;
  // Returns true if the new message opened, false if saving the currently
  // open draft failed so the old composer stayed open.
  open: (seed?: ComposeSeed, placement?: ComposePlacement) => Promise<boolean>;
  // Moves an inline reply to the docked sheet, carrying what was typed, when
  // the user leaves its conversation or minimises it. The seed keeps the
  // conversation's ID, so the reply goes back inline when the user returns.
  dock: (key: number, seed: ComposeSeed, view?: ComposeView) => void;
  // Puts a reply that was docked on leaving its conversation back inline
  // when that conversation shows again, with what was typed meanwhile.
  undock: (threadID: string) => void;
  // What the docked sheet holds right now. The docked sheet registers this.
  capture: (() => ComposeSeed) | null;
  setCapture: (capture: (() => ComposeSeed) | null) => void;
  setActiveDraftID: (key: number, draftID: string | null) => void;
  setDraftStatus: (key: number, hasDraft: boolean, hasUnsavedChanges: boolean) => void;
  // Closes the active compose session immediately without saving when its draft
  // or promoted remote draft message was discarded from Drafts view / Empty Drafts.
  discardOpenDrafts: (targets: DiscardedDraftTargets) => void;
  // Closes the sheet for session `key` only, so a send that finishes after
  // another message opened never closes the newer one.
  close: (key: number) => void;
  /** Clears in-memory composer state on sign-out or user switch. */
  reset: () => void;
  setView: (view: ComposeView) => void;
  setExpandedHeight: (height: number | null) => void;
  setFlush: (flush: (() => Promise<void>) | null) => void;
  setSending: (notice: SendNotice | null) => void;
}

let nextKey = 0;

export const useCompose = create<ComposeState>((set, get) => ({
  session: null,
  view: 'docked',
  expandedHeight: null,
  activeDraftID: null,
  hasDraft: false,
  hasUnsavedChanges: false,
  flush: null,
  capture: null,
  sending: null,
  open: async (seed = {}, placement = 'docked') => {
    const { session, flush } = get();
    if (session && flush) {
      // Only one message is open at a time: store the open one first. When
      // that fails the open message stays, showing why, instead of being lost.
      try {
        await flush();
      } catch {
        set({ view: 'docked' });
        return false;
      }
    }
    // Re-check whether the inline host is still on screen after awaiting
    // flush(), so leaving the conversation mid-save never opens a hidden sheet.
    const resolvedPlacement: ComposePlacement =
      placement === 'inline' && seed.reply?.threadID && hasInlineHost(seed.reply.threadID)
        ? 'inline'
        : 'docked';
    const resolvedSeed: ComposeSeed =
      resolvedPlacement === 'docked' && seed.reply?.threadID
        ? { ...seed, reply: { ...seed.reply, threadID: '' } }
        : seed;
    const currentSession = get().session;
    if (currentSession) {
      clearSessionDismissals(currentSession.key);
    }
    set({
      session: { key: ++nextKey, seed: resolvedSeed, placement: resolvedPlacement },
      view: 'docked',
      expandedHeight: null,
      activeDraftID: resolvedSeed.draft?.id ?? null,
      hasDraft: false,
      hasUnsavedChanges: false,
      flush: null,
    });
    return true;
  },
  dock: (key, seed, view = 'docked') => {
    const { session } = get();
    if (session?.key !== key || session.placement === 'docked') return;
    set({ session: { key, seed, placement: 'docked', movedFromInline: true }, view });
  },
  undock: (threadID) => {
    const { session, capture, view } = get();
    if (!session || session.placement !== 'docked' || view !== 'docked' || !threadID || session.seed.reply?.threadID !== threadID) return;
    if (!hasInlineHost(threadID)) return;
    set({ session: { key: session.key, seed: capture?.() ?? session.seed, placement: 'inline', movedFromInline: false }, capture: null });
  },
  setActiveDraftID: (key, draftID) => {
    const state = get();
    if (state.session?.key !== key || state.activeDraftID === draftID) return;
    set({ activeDraftID: draftID });
  },
  setDraftStatus: (key, hasDraft, hasUnsavedChanges) => {
    const state = get();
    if (state.session?.key !== key) return;
    if (state.hasDraft === hasDraft && state.hasUnsavedChanges === hasUnsavedChanges) return;
    set({ hasDraft, hasUnsavedChanges });
  },
  discardOpenDrafts: ({ draftIDs, messageIDs }) => {
    const state = get();
    const { session } = state;
    if (!session) return;
    const openDraftID = state.activeDraftID ?? session.seed.draft?.id ?? null;
    const openMessageID = session.seed.sourceDraftMessageID ?? null;
    const matchedDraft = openDraftID !== null && Boolean(draftIDs?.includes(openDraftID));
    const matchedMessage = openMessageID !== null && Boolean(messageIDs?.includes(openMessageID));
    if (!matchedDraft && !matchedMessage) return;
    markDraftKeeperDiscarded(session.key);
    clearSessionDismissals(session.key);
    set({
      session: null,
      view: 'docked',
      expandedHeight: null,
      activeDraftID: null,
      hasDraft: false,
      hasUnsavedChanges: false,
      flush: null,
      capture: null,
    });
  },
  close: (key) => {
    if (get().session?.key === key) {
      clearSessionDismissals(key);
      set({ session: null, view: 'docked', expandedHeight: null, activeDraftID: null, hasDraft: false, hasUnsavedChanges: false, flush: null });
    }
  },
  reset: () => {
    clearAllSessionDismissals();
    set({
      session: null,
      view: 'docked',
      expandedHeight: null,
      activeDraftID: null,
      hasDraft: false,
      hasUnsavedChanges: false,
      flush: null,
      capture: null,
      sending: null,
    });
  },
  setView: (view) => set({ view }),
  setExpandedHeight: (expandedHeight) => set({ expandedHeight }),
  setFlush: (flush) => set({ flush }),
  setCapture: (capture) => set({ capture }),
  setSending: (sending) => set({ sending }),
}));

// openCompose is the one entry point other screens use: Mail's Compose
// button, the C shortcut, mailto: links, and reply and forward (inline).
export function openCompose(seed?: ComposeSeed, placement?: ComposePlacement) {
  return useCompose.getState().open(seed, placement);
}

// seedFromDraft reopens a stored draft with everything it holds, including
// the message it answers.
export function seedFromDraft(draft: MailDraft, threadID = ''): ComposeSeed {
  const { source, ...fields } = fieldsFromDraft(draft);
  return {
    ...fields,
    reply: source ? { messageID: source.messageID, kind: source.kind, threadID } : undefined,
    draft: { id: draft.id, etag: draft.etag },
  };
}

// reopenDraft opens a restored or saved draft as the same reply (inline when
// its conversation is still on screen, docked otherwise).
export function reopenDraft(draft: MailDraft, origin?: ReplyOrigin) {
  const placement = placementFor(origin);
  const threadID = placement === 'inline' ? origin!.threadID : '';
  return openCompose(seedFromDraft(draft, threadID), placement);
}

// openDraft reopens a stored draft in the docked sheet.
export async function openDraft(id: string) {
  return openCompose(seedFromDraft(await getDraft(id)));
}

// A popped-out window tells the tab that opened it when it sends, so the
// send toast shows where the user is.
const sentChannel = typeof BroadcastChannel === 'undefined' ? null : new BroadcastChannel('outpost-compose-sent');
const discardedChannel = typeof BroadcastChannel === 'undefined' ? null : new BroadcastChannel('outpost-compose-discarded');

// beginDiscardOpenDrafts pauses autosave and suppresses 404 conflicts on the
// open compose session while a bulk-discard or Empty Drafts request targeting
// it is in flight. Calling the returned release function resumes normal saving
// if the request fails; on success, closeDiscardedCompose marks the keeper
// discarded permanently.
export function beginDiscardOpenDrafts(targets: {
  draftIDs?: readonly string[] | null;
  messageIDs?: readonly string[] | null;
  all?: boolean;
  accountID?: string;
}): () => void {
  const state = useCompose.getState();
  const { session } = state;
  if (!session) return () => undefined;
  const openDraftID = state.activeDraftID ?? session.seed.draft?.id ?? null;
  const openMessageID = session.seed.sourceDraftMessageID ?? null;
  const openAccountID = state.capture?.().accountID ?? session.seed.accountID ?? '';
  const matchedAll =
    Boolean(targets.all) &&
    (openDraftID !== null || openMessageID !== null) &&
    (!targets.accountID || openAccountID === targets.accountID);
  const matchedDraft = openDraftID !== null && Boolean(targets.draftIDs?.includes(openDraftID));
  const matchedMessage = openMessageID !== null && Boolean(targets.messageIDs?.includes(openMessageID));
  if (!matchedAll && !matchedDraft && !matchedMessage) return () => undefined;
  return holdDraftKeeperDiscard(session.key);
}

export function closeDiscardedCompose(targets: DiscardedDraftTargets) {
  if (!targets.draftIDs?.length && !targets.messageIDs?.length) return;
  useCompose.getState().discardOpenDrafts(targets);
  discardedChannel?.postMessage({
    draftIDs: targets.draftIDs ? [...targets.draftIDs] : [],
    messageIDs: targets.messageIDs ? [...targets.messageIDs] : [],
  });
}

export function subscribeDiscardedDrafts(listener: (targets: DiscardedDraftTargets) => void): () => void {
  if (!discardedChannel) return () => undefined;
  const onMessage = (event: MessageEvent<unknown>) => {
    if (!event.data || typeof event.data !== 'object') return;
    const data = event.data as { draftIDs?: unknown; messageIDs?: unknown };
    const draftIDs = Array.isArray(data.draftIDs) ? data.draftIDs.filter((v): v is string => typeof v === 'string') : [];
    const messageIDs = Array.isArray(data.messageIDs) ? data.messageIDs.filter((v): v is string => typeof v === 'string') : [];
    if (draftIDs.length > 0 || messageIDs.length > 0) listener({ draftIDs, messageIDs });
  };
  discardedChannel.addEventListener('message', onMessage);
  return () => discardedChannel.removeEventListener('message', onMessage);
}

discardedChannel?.addEventListener('message', (event: MessageEvent<unknown>) => {
  if (!event.data || typeof event.data !== 'object') return;
  const data = event.data as { draftIDs?: unknown; messageIDs?: unknown };
  const draftIDs = Array.isArray(data.draftIDs) ? data.draftIDs.filter((v): v is string => typeof v === 'string') : [];
  const messageIDs = Array.isArray(data.messageIDs) ? data.messageIDs.filter((v): v is string => typeof v === 'string') : [];
  if (draftIDs.length > 0 || messageIDs.length > 0) {
    useCompose.getState().discardOpenDrafts({ draftIDs, messageIDs });
  }
});

export function announceSent(outboxID: string, deliverAt?: string) {
  sentChannel?.postMessage(deliverAt ? { outboxID, deliverAt } : outboxID);
}

sentChannel?.addEventListener('message', (event: MessageEvent<unknown>) => {
  if (typeof event.data === 'string') {
    useCompose.getState().setSending({ kind: 'outbox', outboxID: event.data });
  } else if (
    event.data &&
    typeof event.data === 'object' &&
    'outboxID' in event.data &&
    typeof event.data.outboxID === 'string' &&
    'deliverAt' in event.data &&
    typeof event.data.deliverAt === 'string'
  ) {
    useCompose.getState().setSending({ kind: 'scheduled', outboxID: event.data.outboxID, deliverAt: event.data.deliverAt });
  }
});
