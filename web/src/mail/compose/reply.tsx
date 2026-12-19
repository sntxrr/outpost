import { Forward, Reply, ReplyAll } from 'lucide-react';
import { useQuery } from '@tanstack/react-query';
import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { preferencesQuery } from '../../api/queries';
import { useDateTimePreferences } from '../../lib/date-time';
import { isPhoneViewport, useIsPhone } from '../../lib/phone';
import { useMailAccounts } from '../accounts-query';
import { configuredShortcuts, type ShortcutActionId } from '../../shortcuts/registry';
import { useShortcuts } from '../../shortcuts/use-shortcuts';
import { IconButton } from '../../components/ui/icon-button';
import { LazyBoundary, lazyComponent } from '../../components/ui/lazy-boundary';
import { fromAddress, getReplySeed } from './drafts';
import { hasInlineHost, openCompose, registerInlineHost, useCompose, type ReplyKind } from './store';
import '../conversation-reader.css';
import '../mail.css';

const LazyComposeSheet = lazyComponent(() =>
  import('./compose-sheet').then((m) => ({ default: m.ComposeSheet })),
);

const replyShortcuts: Partial<Record<ShortcutActionId, ReplyKind>> = {
  'email.reply': 'reply',
  'email.replyAll': 'reply_all',
  'email.forward': 'forward',
};

// The message a reply answers. In a conversation it is one of its messages;
// with grouping off it is the open message.
export type ReplySource = { id: string; is_draft?: boolean };

// openReply opens a reply, reply all or forward inline below the message it
// answers, starting from what the server builds for it.
// When the User has left that conversation by the time the server answers
// (stillHere is false), it opens docked instead of hidden.
export async function openReply(
  message: ReplySource,
  kind: ReplyKind,
  threadID: string,
  stillHere = () => true,
  timezone?: string,
) {
  const seed = await getReplySeed(message.id, kind, timezone);
  return openCompose({
    accountID: seed.account_id,
    identityID: seed.identity_id,
    // The identity's reply signature, above the quote, when one is configured.
    replySignatureID: seed.reply_signature_id || undefined,
    bodyHTML: seed.body_html,
    bodyText: seed.body_text,
    to: (seed.to ?? []).map(fromAddress),
    cc: (seed.cc ?? []).map(fromAddress),
    subject: seed.subject,
    quoteHTML: seed.quote_html,
    // A forward starts with the original's files, which the User can remove.
    attachments: (seed.attachments ?? []).map((file) => ({
      id: '', sourcePartID: file.part_id, filename: file.filename, contentType: file.content_type, sizeBytes: file.size_bytes,
    })),
    reply: { messageID: seed.source_message_id, kind, threadID },
  }, !isPhoneViewport() && stillHere() ? 'inline' : 'docked');
}

// The message Reply answers: the newest one that is not an unsent draft.
export function replyTarget(messages: readonly ReplySource[]) {
  return messages.find((m) => !m.is_draft) ?? null;
}

// Starts replies to messages in one conversation, keeping whether one is
// being prepared and whether the last one failed.
export function useReplyStarter(userID: string, threadID: string) {
  const accounts = useMailAccounts(userID).data;
  const { timezone } = useDateTimePreferences(userID);
  const canSend = (accounts ?? []).some((account) => account.has_smtp);
  const [opening, setOpening] = useState(false);
  const [failed, setFailed] = useState(false);
  const shownThread = useRef<string | null>(threadID);
  useEffect(() => {
    shownThread.current = threadID;
    return () => { shownThread.current = null; };
  }, [threadID]);
  const start = useCallback((kind: ReplyKind, target: ReplySource) => {
    if (opening) return;
    setOpening(true);
    setFailed(false);
    openReply(target, kind, threadID, () => shownThread.current === threadID, timezone)
      .catch(() => setFailed(true))
      .finally(() => setOpening(false));
  }, [opening, threadID, timezone]);
  const explanation = accounts !== undefined && !canSend ? 'No account can send mail' : '';
  return { canSend, opening, failed, start, explanation };
}

// R, A and F for the open conversation: they answer its newest message.
export function ReplyShortcuts({
  userID, threadID, messages,
}: {
  userID: string;
  threadID: string;
  messages: readonly ReplySource[];
}) {
  const { canSend, start, failed } = useReplyStarter(userID, threadID);
  const target = replyTarget(messages);
  const { data: prefs } = useQuery(preferencesQuery(userID));
  const definitions = useMemo(() => configuredShortcuts(prefs?.shortcuts)
    .filter(({ id }) => id in replyShortcuts), [prefs?.shortcuts]);
  const onAction = useCallback((action: ShortcutActionId) => {
    const kind = replyShortcuts[action];
    if (kind && canSend && target) start(kind, target);
  }, [canSend, start, target]);
  useShortcuts(onAction, false, definitions);
  return failed ? <span role="alert" className="mail-reply-note">Could not start the reply. Try again.</span> : null;
}

// Reply, Reply all and Forward on one message, so it is clear which message
// a reply answers. Reply shows its name; the others are icons. With no
// account that can send, they are off and say why.
export function MessageReplyButtons({
  userID, threadID, message,
}: {
  userID: string;
  threadID: string;
  message: ReplySource;
}) {
  const noteID = useId();
  const { canSend, opening, failed, start, explanation } = useReplyStarter(userID, threadID);
  const { data: prefs } = useQuery(preferencesQuery(userID));
  const bindings = useMemo(() => Object.fromEntries(configuredShortcuts(prefs?.shortcuts)
    .filter(({ id }) => id in replyShortcuts).map(({ id, binding }) => [id, binding])), [prefs?.shortcuts]);
  if (message.is_draft) return null;
  const enabled = canSend && !opening;
  const buttons: { kind: ReplyKind; id: ShortcutActionId; label: string; icon: typeof Reply }[] = [
    { kind: 'reply', id: 'email.reply', label: 'Reply', icon: Reply },
    { kind: 'reply_all', id: 'email.replyAll', label: 'Reply all', icon: ReplyAll },
    { kind: 'forward', id: 'email.forward', label: 'Forward', icon: Forward },
  ];
  return (
    <div className="mail-message-reply" role="group" aria-label="Reply">
      {explanation && <span id={noteID} className="mail-reply-note">{explanation}</span>}
      {failed && <span role="alert" className="mail-reply-note">Could not start the reply. Try again.</span>}
      {buttons.map(({ kind, id, label, icon }) => (
        <IconButton
          key={kind}
          icon={icon}
          label={label}
          shortcut={bindings[id]}
          className={kind === 'reply' ? 'mail-reply-labelled' : undefined}
          disabled={!enabled}
          aria-describedby={explanation ? noteID : undefined}
          onClick={() => start(kind, message)}
        />
      ))}
    </div>
  );
}

// Marks this conversation as on screen, so a reply to it opens inline.
export function useInlineHost(threadID: string) {
  useEffect(() => registerInlineHost(threadID), [threadID]);
}

// The message in this conversation a reply opened here answers, whether the
// reply is inline or was docked when the User left. Null when there is none.
export function useInlineReplyFor(threadID: string) {
  return useCompose((s) => (threadID && s.session?.seed.reply?.threadID === threadID ? s.session.seed.reply.messageID : null));
}

// The reply being written to this conversation, inline below the message it
// answers. A reply docked when the User left comes back here, with what was
// typed meanwhile.
export function InlineReply({ userID, threadID }: { userID: string; threadID: string }) {
  const isPhone = useIsPhone();
  const undock = useCompose((s) => s.undock);
  const session = useCompose((s) => s.session);
  const view = useCompose((s) => s.view);
  const mountedKeyRef = useRef<number | null>(null);
  const handleInlineMount = useCallback((key: number) => {
    mountedKeyRef.current = key;
  }, []);
  useEffect(() => {
    if (isPhone) return undefined;
    // Children's effects run before their parent's, so this slot counts as a
    // host itself before asking for the reply back.
    const release = registerInlineHost(threadID);
    undock(threadID);
    return () => {
      release();
      // If the user leaves the conversation before the lazy ComposeSheet
      // finishes mounting, dock the session so the reply does not stay hidden.
      queueMicrotask(() => {
        const current = useCompose.getState().session;
        if (
          current?.placement === 'inline'
          && current.seed.reply?.threadID === threadID
          && mountedKeyRef.current !== current.key
          && !hasInlineHost(threadID)
        ) {
          useCompose.getState().dock(current.key, current.seed);
        }
      });
    };
  }, [isPhone, threadID, undock]);
  useEffect(() => {
    if (!isPhone && view !== 'minimized') undock(threadID);
  }, [isPhone, threadID, undock, view]);
  if (isPhone || session?.placement !== 'inline' || session.seed.reply?.threadID !== threadID) return null;
  return (
    <LazyBoundary
      label="Email composer"
      resetKey={session.key}
      onError={() => useCompose.getState().close(session.key)}
    >
      <LazyComposeSheet key={session.key} userID={userID} session={session} mode="inline" onInlineMount={handleInlineMount} />
    </LazyBoundary>
  );
}
