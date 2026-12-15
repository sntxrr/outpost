import type { MailAddress, MailConversationSummary, MailMessageSummary } from './api';
import { formatAddressDisplay } from './format';

/** One row of the message list: a conversation, or a single message when grouping is off. */
export interface ListRow {
  /** thr_ for a conversation, msg_ for a message. */
  id: string;
  /** The newest message the row shows. */
  messageID: string;
  accountID: string;
  folderRole?: string;
  /** In mixed unified views (All Mail, Starred), true when the server says move_to_inbox will move at least one in-scope message. */
  canMoveToInbox?: boolean;
  senders: string;
  senderAddresses: string;
  /** Distinct normalized lowercase sender email addresses represented by this row. */
  senderEmails: string[];
  primarySender: MailAddress | null;
  subject: string;
  snippet: string;
  receivedAt: string;
  /** Where the row sorts in lists: received/latest time, resurfaced snooze time, or linked draft edit time, whichever is latest. */
  sortAt: string;
  isRead: boolean;
  isFlagged: boolean;
  isPinned: boolean;
  hasAttachments: boolean;
  count: number;
  /** When a snoozed row comes back. */
  snoozedUntil?: string;
  /** True when the conversation (or flat message's thread) has a saved draft linked to it. */
  hasDraft?: boolean;
  /** Number of deduplicated drafts linked to the conversation. */
  draftCount?: number;
  /** Newest linked draft ID (drf_... or msg_...). */
  draftID?: string;
  /** Preview of the newest linked draft. */
  draftSnippet?: string;
  /** When the newest linked draft was last edited. */
  draftUpdatedAt?: string;
}

/** What Undo puts back besides the mail: the open message and the selected rows. */
export interface UndoPoint {
  scopeKey: string;
  /** The open message, when the action took it away. */
  open: string | null;
  selected: string[];
  touchMode: boolean;
}

/** The role of the folder every row is in, when they share one. */
export function sharedFolderRole(rows: ListRow[]): string | undefined {
  const role = rows[0]?.folderRole;
  return role && rows.every((row) => row.folderRole === role) ? role : undefined;
}

export function conversationRow(c: MailConversationSummary): ListRow {
  const people = c.participants?.length ? c.participants : c.from ? [c.from] : [];
  const emailSet = new Set<string>();
  if (c.from?.address) emailSet.add(c.from.address.trim().toLowerCase());
  for (const p of people) {
    if (p.address) emailSet.add(p.address.trim().toLowerCase());
  }
  return {
    id: c.id,
    messageID: c.latest_message_id,
    accountID: c.account_id,
    senders: people.length ? people.map((p) => formatAddressDisplay(p)).join(', ') : formatAddressDisplay(null),
    senderAddresses: people.map((p) => p.address ?? '').join(' '),
    senderEmails: [...emailSet],
    primarySender: c.from ?? people[0] ?? null,
    subject: c.subject,
    snippet: c.snippet,
    receivedAt: c.latest_at,
    sortAt: c.sort_at || c.latest_at,
    isRead: c.is_read,
    isFlagged: c.is_flagged,
    isPinned: c.is_pinned,
    hasAttachments: c.has_attachments,
    count: c.message_count,
    snoozedUntil: c.snoozed_until || undefined,
    hasDraft: c.has_draft || undefined,
    draftCount: c.draft_count || undefined,
    draftID: c.draft_id || undefined,
    draftSnippet: c.draft_snippet || undefined,
    draftUpdatedAt: c.draft_updated_at || undefined,
  };
}

/** What the rows are called in a notice. */
export function rowNoun(rows: readonly Pick<ListRow, 'id'>[]): string {
  const conversations = rows.filter((row) => row.id.startsWith('thr_')).length;
  if (conversations === rows.length) return 'conversation';
  return conversations === 0 ? 'message' : 'item';
}

export function messageRow(m: MailMessageSummary): ListRow {
  const fromEmail = m.from?.address?.trim().toLowerCase() ?? '';
  return {
    id: m.id,
    messageID: m.id,
    accountID: m.account_id,
    senders: formatAddressDisplay(m.from),
    senderAddresses: m.from?.address ?? '',
    senderEmails: fromEmail ? [fromEmail] : [],
    primarySender: m.from ?? null,
    subject: m.subject,
    snippet: m.snippet,
    receivedAt: m.received_at,
    sortAt: m.sort_at || m.received_at,
    isRead: m.is_read,
    isFlagged: m.is_flagged,
    isPinned: m.is_pinned,
    hasAttachments: m.has_attachments,
    count: 1,
    snoozedUntil: m.snoozed_until || undefined,
    hasDraft: m.has_draft || undefined,
    draftID: m.draft_id || undefined,
    draftSnippet: m.draft_snippet || undefined,
    draftUpdatedAt: m.draft_updated_at || undefined,
  };
}
