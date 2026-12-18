import type { SyntheticMailThread } from '@/synthetic';

export type EmailMailboxFilter = 'inbox' | 'unread' | 'starred' | 'drafts' | 'archive';

export interface EmailFilterOption {
  readonly id: EmailMailboxFilter;
  readonly label: string;
}

export const EMAIL_FILTER_OPTIONS: readonly EmailFilterOption[] = [
  { id: 'inbox', label: 'Inbox' },
  { id: 'unread', label: 'Unread' },
  { id: 'starred', label: 'Starred' },
  { id: 'drafts', label: 'Drafts' },
  { id: 'archive', label: 'Archive' },
] as const;

export interface ArchivedUndoState {
  readonly threadId: string;
  readonly subject: string;
  readonly previousFolder: SyntheticMailThread['folder'];
}

export interface InlineTextSegment {
  readonly text: string;
  readonly isMono: boolean;
}

export function getInitials(name: string): string {
  const parts = name
    .trim()
    .split(/\s+/)
    .filter((part) => part.length > 0);
  if (parts.length === 0) {
    return '?';
  }
  const first = parts[0]?.[0] ?? '';
  const last = parts.length > 1 ? (parts[parts.length - 1]?.[0] ?? '') : '';
  return `${first}${last}`.toUpperCase();
}

export function formatAttachmentSize(bytes: number): string {
  if (bytes < 1024) {
    return `${bytes} B`;
  }
  const kb = bytes / 1024;
  if (kb < 1024) {
    return `${Math.round(kb)} KB`;
  }
  const mb = kb / 1024;
  return `${mb.toFixed(1)} MB`;
}

export function matchesEmailFilter(
  thread: SyntheticMailThread,
  filter: EmailMailboxFilter,
): boolean {
  switch (filter) {
    case 'inbox':
      return thread.folder === 'inbox';
    case 'unread':
      return thread.folder === 'inbox' && !thread.is_read;
    case 'starred':
      return thread.is_flagged;
    case 'drafts':
      return thread.has_draft;
    case 'archive':
      return thread.folder === 'archive';
  }
}

export function getEmailFilterCounts(
  threads: readonly SyntheticMailThread[],
): Record<EmailMailboxFilter, number> {
  const counts: Record<EmailMailboxFilter, number> = {
    inbox: 0,
    unread: 0,
    starred: 0,
    drafts: 0,
    archive: 0,
  };

  for (const thread of threads) {
    if (thread.folder === 'inbox') {
      counts.inbox += 1;
      if (!thread.is_read) {
        counts.unread += 1;
      }
    }
    if (thread.is_flagged) {
      counts.starred += 1;
    }
    if (thread.has_draft) {
      counts.drafts += 1;
    }
    if (thread.folder === 'archive') {
      counts.archive += 1;
    }
  }

  return counts;
}

const INLINE_CODE_PATTERN =
  /(`[^`]+`|\b(?:PDF\/X-4|SQLite|outpost\.[a-z0-9.-]+|Drive\/[A-Za-z0-9/_-]+|[A-Za-z0-9._-]+\.(?:pdf|svg|jpg|png))\b)/g;

/**
 * Splits a message body paragraph into Inter prose and JetBrains Mono technical/code spans.
 */
export function splitInlineCodeSegments(paragraph: string): readonly InlineTextSegment[] {
  const segments: InlineTextSegment[] = [];
  let cursor = 0;

  for (const match of paragraph.matchAll(INLINE_CODE_PATTERN)) {
    const raw = match[0];
    const start = match.index ?? 0;
    if (start > cursor) {
      segments.push({ text: paragraph.slice(cursor, start), isMono: false });
    }
    const cleaned = raw.startsWith('`') && raw.endsWith('`') ? raw.slice(1, -1) : raw;
    segments.push({ text: cleaned, isMono: true });
    cursor = start + raw.length;
  }

  if (cursor < paragraph.length) {
    segments.push({ text: paragraph.slice(cursor), isMono: false });
  }

  return segments.length > 0 ? segments : [{ text: paragraph, isMono: false }];
}
