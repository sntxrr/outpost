import {
  requireData,
  type components,
  type OutpostApiClient,
} from '@outpost/api-client';

import type { ShellRouteId } from '@/navigation';
import type {
  ContactSearchHit as OfflineContactSearchHit,
  MailSearchHit as OfflineMailSearchHit,
  RecentSearchScope,
} from '@/storage';

export type OnlineMailSearchHit = components['schemas']['MailSearchHit'];
export type OnlineMailSearchResults = components['schemas']['MailSearchResults'];
export type OnlineContactSearchHit = components['schemas']['ContactSearchHit'];
export type OnlineContactSearchResults = components['schemas']['ContactSearchResults'];
export type MailRemoteSearchResult = components['schemas']['MailRemoteSearchResult'];
export type MailRemoteSearchAccount = components['schemas']['MailRemoteSearchAccount'];
export type HighlightedText = components['schemas']['HighlightedText'];

/**
 * Only shipped Wave 1 Apps appear as Unified Search scopes (`#998` §2.3).
 */
export type UnifiedSearchScope = 'all' | 'email' | 'contacts';

export const UNIFIED_SEARCH_SCOPES: readonly UnifiedSearchScope[] = [
  'all',
  'email',
  'contacts',
] as const;

export const UNIFIED_SEARCH_SCOPE_LABELS: Readonly<Record<UnifiedSearchScope, string>> = {
  all: 'All',
  email: 'Email',
  contacts: 'Contacts',
};

/** Maximum hits shown per App group when the active scope is `All`. */
export const ALL_SCOPE_PREVIEW_LIMIT = 5;

/** Page size when viewing full Email or Contacts search results. */
export const FULL_SCOPE_PAGE_LIMIT = 25;

export interface MailFilterState {
  readonly unread: boolean;
  readonly starred: boolean;
  readonly hasAttachment: boolean;
}

export const EMPTY_MAIL_FILTERS: MailFilterState = {
  unread: false,
  starred: false,
  hasAttachment: false,
};

export interface ContactsFilterState {
  readonly addressBookId: string | null;
  readonly groupId: string | null;
}

export const EMPTY_CONTACTS_FILTERS: ContactsFilterState = {
  addressBookId: null,
  groupId: null,
};

export interface ParsedOfflineMailQuery {
  readonly textQuery: string;
  readonly unreadOnly: boolean;
  readonly starredOnly: boolean;
  readonly hasAttachmentsOnly: boolean;
  readonly fromFilter: string | null;
}

export interface HighlightSegment {
  readonly text: string;
  readonly highlighted: boolean;
}

export interface RemoteSearchFormattedStatus {
  readonly summary: string | null;
  readonly problems: readonly { readonly id: string; readonly text: string }[];
}

export interface UnifiedMailResultItem {
  readonly messageId: string;
  readonly threadId: string;
  readonly accountId: string;
  readonly folderId: string;
  readonly folderName: string;
  readonly folderRole: string;
  readonly subject: string;
  readonly subjectHighlight?: HighlightedText | null;
  readonly senderName: string;
  readonly senderAddress: string;
  readonly snippet: string;
  readonly excerptHighlight?: HighlightedText | null;
  readonly dateIso: string;
  readonly isRead: boolean;
  readonly isStarred: boolean;
  readonly hasAttachments: boolean;
  readonly source: 'online' | 'offline';
}

export interface UnifiedContactResultItem {
  readonly contactId: string;
  readonly addressBookId: string;
  readonly addressBookName: string;
  readonly displayName: string;
  readonly nameHighlight?: HighlightedText | null;
  readonly organization: string;
  readonly emails: readonly string[];
  readonly phones: readonly string[];
  readonly snippetHighlight?: HighlightedText | null;
  readonly trashed: boolean;
  readonly source: 'online' | 'offline';
}

/**
 * Maps the currently active shell route to the default Unified Search scope:
 * - Email -> `email`
 * - Contacts -> `contacts`
 * - Placeholder Apps (Calendar, Tasks, Drive, Notes) & Settings -> `all`
 */
export function resolveDefaultSearchScope(activeRoute: ShellRouteId): UnifiedSearchScope {
  if (activeRoute === 'email') {
    return 'email';
  }
  if (activeRoute === 'contacts') {
    return 'contacts';
  }
  return 'all';
}

export function toRecentSearchScope(scope: UnifiedSearchScope): RecentSearchScope {
  if (scope === 'email') {
    return 'mail';
  }
  if (scope === 'contacts') {
    return 'contacts';
  }
  return 'all';
}

export function fromRecentSearchScope(scope: RecentSearchScope): UnifiedSearchScope {
  if (scope === 'mail') {
    return 'email';
  }
  if (scope === 'contacts') {
    return 'contacts';
  }
  return 'all';
}

function hasOperatorToken(tokens: readonly string[], targets: readonly string[]): boolean {
  const loweredTargets = new Set(targets.map((t) => t.toLowerCase()));
  return tokens.some((token) => loweredTargets.has(token.toLowerCase()));
}

/**
 * Combines the user's raw search box input (preserving typed operators such as
 * `from:`, `to:`, `in:`, `before:`, `after:`, `-exclude`, and `"phrases"`)
 * with active Email filter chips (`Unread`, `Starred`, `Has attachment`),
 * avoiding duplicate operator tokens.
 */
export function buildOnlineMailQuery(rawQuery: string, filters: MailFilterState): string {
  const trimmed = rawQuery.trim();
  const tokens = trimmed ? (trimmed.match(/"[^"]*"|\S+/g) ?? []) : [];
  const additions: string[] = [];

  if (filters.unread && !hasOperatorToken(tokens, ['is:unread'])) {
    additions.push('is:unread');
  }
  if (filters.starred && !hasOperatorToken(tokens, ['is:flagged'])) {
    additions.push('is:flagged');
  }
  if (
    filters.hasAttachment &&
    !hasOperatorToken(tokens, ['has:attachment', 'has:attachments'])
  ) {
    additions.push('has:attachments');
  }

  if (additions.length === 0) {
    return trimmed;
  }
  return trimmed ? `${trimmed} ${additions.join(' ')}` : additions.join(' ');
}

/**
 * Extracts Email operators (`is:unread`, `is:flagged`, `has:attachment`, `from:...`)
 * alongside active Email filter chips so on-device FTS5 search handles both
 * typed operators and filter chips consistently while offline.
 */
export function parseOfflineMailQuery(
  rawQuery: string,
  filters: MailFilterState,
): ParsedOfflineMailQuery {
  const trimmed = rawQuery.trim();
  const tokens = trimmed ? (trimmed.match(/"[^"]*"|\S+/g) ?? []) : [];

  let unreadOnly = filters.unread;
  let starredOnly = filters.starred;
  let hasAttachmentsOnly = filters.hasAttachment;
  let fromFilter: string | null = null;
  const textParts: string[] = [];

  for (const token of tokens) {
    const lower = token.toLowerCase();
    if (lower === 'is:unread') {
      unreadOnly = true;
      continue;
    }
    if (lower === 'is:flagged') {
      starredOnly = true;
      continue;
    }
    if (lower === 'has:attachment' || lower === 'has:attachments') {
      hasAttachmentsOnly = true;
      continue;
    }
    if (lower.startsWith('from:')) {
      const value = token.slice(5).replace(/^"+|"+$/g, '').trim();
      if (value) {
        fromFilter = value;
        textParts.push(value);
      }
      continue;
    }
    textParts.push(token);
  }

  return {
    textQuery: textParts.join(' ').trim(),
    unreadOnly,
    starredOnly,
    hasAttachmentsOnly,
    fromFilter,
  };
}

export function hasEffectiveSearchQuery(
  rawQuery: string,
  scope: UnifiedSearchScope,
  mailFilters: MailFilterState,
): boolean {
  if (rawQuery.trim().length > 0) {
    return true;
  }
  if (scope === 'email') {
    return mailFilters.unread || mailFilters.starred || mailFilters.hasAttachment;
  }
  return false;
}

/**
 * Splits a server `HighlightedText` into plain & highlighted segments using
 * Unicode code point offsets (matching Go's `HighlightSpan` contract).
 */
export function splitHighlightedText(
  highlighted?: HighlightedText | null,
): HighlightSegment[] {
  if (!highlighted || !highlighted.text) {
    return [];
  }
  const codePoints = Array.from(highlighted.text);
  const spans = highlighted.spans ?? [];
  if (spans.length === 0) {
    return [{ text: highlighted.text, highlighted: false }];
  }

  const normalized = spans
    .map((span) => ({
      start: Math.max(0, Math.min(codePoints.length, Math.floor(span.start))),
      end: Math.max(0, Math.min(codePoints.length, Math.floor(span.end))),
    }))
    .filter((span) => span.end > span.start)
    .sort((a, b) => a.start - b.start);

  if (normalized.length === 0) {
    return [{ text: highlighted.text, highlighted: false }];
  }

  const segments: HighlightSegment[] = [];
  let cursor = 0;
  for (const span of normalized) {
    const start = Math.max(cursor, span.start);
    const end = Math.max(start, span.end);
    if (start > cursor) {
      segments.push({
        text: codePoints.slice(cursor, start).join(''),
        highlighted: false,
      });
    }
    if (end > start) {
      segments.push({
        text: codePoints.slice(start, end).join(''),
        highlighted: true,
      });
    }
    cursor = Math.max(cursor, end);
  }
  if (cursor < codePoints.length) {
    segments.push({
      text: codePoints.slice(cursor).join(''),
      highlighted: false,
    });
  }
  return segments;
}

function plural(n: number, one: string, many: string): string {
  return n === 1 ? `1 ${one}` : `${n} ${many}`;
}

function formatRemoteAccountProblem(account: MailRemoteSearchAccount): string | null {
  switch (account.status) {
    case 'searched':
      return null;
    case 'auth_failed':
      return `${account.account_name}: sign-in failed. Reconnect the account in Settings.`;
    case 'charset_unsupported':
      return `${account.account_name}: this server can only search English letters and numbers.`;
    default:
      return `${account.account_name}: ${account.message || 'could not search this account.'}`;
  }
}

export function formatRemoteSearchSummary(
  result: MailRemoteSearchResult,
): RemoteSearchFormattedStatus {
  const problems = (result.accounts ?? [])
    .map((account) => ({
      id: account.account_id,
      text: formatRemoteAccountProblem(account),
    }))
    .filter(
      (entry): entry is { readonly id: string; readonly text: string } =>
        entry.text !== null,
    );

  const showSummary =
    result.accounts.length === 0 ||
    result.accounts.some((account) => account.status === 'searched');

  if (!showSummary) {
    return { summary: null, problems };
  }

  if (result.matched === 0) {
    return {
      summary: 'Nothing else on the server matches this search.',
      problems,
    };
  }

  const found = `The server found ${plural(result.matched, 'match', 'matches')}.`;
  let detail: string;
  if (result.hydrated > 0) {
    detail = `Downloaded ${plural(result.hydrated, 'older message', 'older messages')} into Outpost.`;
  } else if (result.already_local >= result.matched) {
    detail = 'They were already here.';
  } else {
    detail = 'None of the other matches could be downloaded.';
  }

  const summary = result.limited
    ? `${found} ${detail} Each server search brings in at most ${result.limit}, newest first. Narrow the search to find the rest.`
    : `${found} ${detail}`;

  return { summary, problems };
}

export function getViewerTimezone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  } catch {
    return 'UTC';
  }
}

export function normalizeOnlineMailHit(hit: OnlineMailSearchHit): UnifiedMailResultItem {
  return {
    messageId: hit.id,
    threadId: hit.thread_id,
    accountId: hit.account_id,
    folderId: hit.folder_id,
    folderName: hit.folder_name,
    folderRole: hit.folder_role,
    subject: hit.subject,
    subjectHighlight: hit.subject_highlight,
    senderName: hit.from?.name ?? '',
    senderAddress: hit.from?.address ?? '',
    snippet: hit.excerpt?.text ?? hit.snippet,
    excerptHighlight: hit.excerpt ?? null,
    dateIso: hit.sort_at || hit.received_at || hit.sent_at || '',
    isRead: hit.is_read,
    isStarred: hit.is_flagged,
    hasAttachments: hit.has_attachments,
    source: 'online',
  };
}

export function normalizeOfflineMailHit(hit: OfflineMailSearchHit): UnifiedMailResultItem {
  return {
    messageId: hit.messageId,
    threadId: hit.threadId,
    accountId: hit.accountId,
    folderId: hit.folderId,
    folderName: '',
    folderRole: '',
    subject: hit.subject,
    subjectHighlight: null,
    senderName: hit.senderName,
    senderAddress: hit.senderAddress,
    snippet: hit.snippet,
    excerptHighlight: null,
    dateIso: hit.date,
    isRead: hit.isRead,
    isStarred: hit.isStarred,
    hasAttachments: hit.hasAttachments,
    source: 'offline',
  };
}

export function normalizeOnlineContactHit(
  hit: OnlineContactSearchHit,
): UnifiedContactResultItem {
  return {
    contactId: hit.id,
    addressBookId: hit.address_book_id,
    addressBookName: hit.address_book,
    displayName: hit.name_highlight.text,
    nameHighlight: hit.name_highlight,
    organization: hit.organization,
    emails: hit.emails ?? [],
    phones: [],
    snippetHighlight: hit.snippet ?? null,
    trashed: Boolean(hit.trashed),
    source: 'online',
  };
}

export function normalizeOfflineContactHit(
  hit: OfflineContactSearchHit,
  bookNameById?: ReadonlyMap<string, string>,
): UnifiedContactResultItem {
  return {
    contactId: hit.contactId,
    addressBookId: hit.addressBookId,
    addressBookName: bookNameById?.get(hit.addressBookId) ?? '',
    displayName: hit.displayName || [hit.firstName, hit.lastName].filter(Boolean).join(' '),
    nameHighlight: null,
    organization: hit.organization,
    emails: hit.emails,
    phones: hit.phones,
    snippetHighlight: null,
    trashed: false,
    source: 'offline',
  };
}

export const SEARCH_QUERY_KEYS = {
  mail: (q: string, timezone: string, limit: number, cursor?: string) =>
    ['unified-search', 'mail', q, timezone, limit, cursor ?? null] as const,
  contacts: (
    q: string,
    addressBookId: string | null,
    groupId: string | null,
    limit: number,
    cursor?: string,
  ) =>
    [
      'unified-search',
      'contacts',
      q,
      addressBookId ?? null,
      groupId ?? null,
      limit,
      cursor ?? null,
    ] as const,
} as const;

export async function searchMailOnline(
  apiClient: OutpostApiClient,
  params: {
    readonly q: string;
    readonly timezone: string;
    readonly limit: number;
    readonly cursor?: string;
  },
  signal?: AbortSignal,
): Promise<OnlineMailSearchResults> {
  return requireData(
    await apiClient.GET('/api/v1/mail/search', {
      params: {
        query: {
          q: params.q,
          timezone: params.timezone,
          limit: params.limit,
          ...(params.cursor ? { cursor: params.cursor } : {}),
        },
      },
      signal,
    }),
  );
}

export async function searchContactsOnline(
  apiClient: OutpostApiClient,
  params: {
    readonly q: string;
    readonly addressBookId?: string | null;
    readonly groupId?: string | null;
    readonly limit: number;
    readonly cursor?: string;
  },
  signal?: AbortSignal,
): Promise<OnlineContactSearchResults> {
  return requireData(
    await apiClient.GET('/api/v1/contacts/search', {
      params: {
        query: {
          q: params.q,
          limit: params.limit,
          ...(params.addressBookId ? { address_book_id: params.addressBookId } : {}),
          ...(params.groupId ? { group_id: params.groupId } : {}),
          ...(params.cursor ? { cursor: params.cursor } : {}),
        },
      },
      signal,
    }),
  );
}

export async function searchMailRemoteOnline(
  apiClient: OutpostApiClient,
  params: {
    readonly q: string;
    readonly timezone: string;
  },
): Promise<MailRemoteSearchResult> {
  return requireData(
    await apiClient.POST('/api/v1/mail/search/remote', {
      body: {
        q: params.q,
        timezone: params.timezone,
      },
    }),
  );
}
