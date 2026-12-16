import { apiClient } from '../api/client';
import { requireData } from '../api/result';
import type { components, operations } from '../api/schema';

export type MailSearchHit = components['schemas']['MailSearchHit'];
type SearchQuery = NonNullable<operations['searchMail']['parameters']['query']>;

const messageIDPattern = /^(msg|thr)_[0-9a-f-]{36}$/;
const folderIDPattern = /^mfl_[0-9a-f-]{36}$/;
const mailViewIDPattern = /^[a-z0-9][a-z0-9_-]{0,63}$/i;

export async function searchMailRequest(query: SearchQuery, signal: AbortSignal) {
  return requireData(await apiClient.GET('/api/v1/mail/search', { params: { query }, signal }));
}

/**
 * The screen a phone shows over the list: the mailboxes, or the open message.
 * Each is a history entry of its own, so Back returns to the list.
 */
export type MailPhoneScreen = 'mailboxes' | 'message';

/**
 * Supported values for `/mail?view=...`: phone sub-screens plus direct
 * deep-linking to Mail Outbox (`/mail?view=outbox`) and Follow-ups
 * (`/mail?view=follow_ups`).
 */
export type MailRouteView = MailPhoneScreen | 'outbox' | 'follow_ups';

/**
 * Reads the Email search (?q=), a message to open (?message=), a folder to
 * open (?folder=), a Mail View to open (?mail_view=), and the view (?view=)
 * from the address bar.
 */
export function validateMailSearch({ q, message, folder, mail_view, view, sort }: Record<string, unknown>): {
  q?: string;
  message?: string;
  folder?: string;
  mail_view?: string;
  view?: MailRouteView;
  sort?: 'newest';
} {
  const query = typeof q === 'number' && Number.isSafeInteger(q) ? String(q) : q;
  const validated: {
    q?: string;
    message?: string;
    folder?: string;
    mail_view?: string;
    view?: MailRouteView;
    sort?: 'newest';
  } = {
    q: typeof query === 'string' && query ? query.slice(0, 1024) : undefined,
    message: typeof message === 'string' && messageIDPattern.test(message) ? message : undefined,
    folder: typeof folder === 'string' && folderIDPattern.test(folder) ? folder : undefined,
    view:
      view === 'mailboxes' || view === 'message' || view === 'outbox' || view === 'follow_ups'
        ? view
        : undefined,
  };
  if (typeof mail_view === 'string' && mailViewIDPattern.test(mail_view)) {
    validated.mail_view = mail_view;
  }
  if (sort === 'newest') validated.sort = 'newest';
  return validated;
}

/** The filters. Each one adds or removes one search operator in the query text. */
export const popoverFilters = [
  { operator: 'is:unread', label: 'Unread' },
  { operator: 'is:flagged', label: 'Starred' },
  { operator: 'has:attachments', label: 'Has attachment' },
] as const;
export const anywhereFilter = { operator: 'in:anywhere', label: 'Include Trash and Spam' } as const;

const filterOperatorCanonical = new Map<string, string>([
  ...popoverFilters.map(({ operator }) => [operator, operator] as const),
  [anywhereFilter.operator, anywhereFilter.operator],
  ['has:attachment', 'has:attachments'],
]);

/**
 * Splits the query into what the User typed and the filters in use. The
 * filters show as chips, never as text in the box. Each filter is removed
 * with the one space before it, so the text keeps a trailing space as typed.
 */
export function splitMailQuery(query: string): { text: string; filters: string[] } {
  const filters: string[] = [];
  let text = '';
  let last = 0;
  for (const match of query.matchAll(/"[^"]*"|\S+/g)) {
    const canonical = filterOperatorCanonical.get(match[0].toLowerCase());
    if (!canonical) continue;
    const start = match.index > last && /\s/.test(query[match.index - 1] ?? '') ? match.index - 1 : match.index;
    text += query.slice(last, start);
    last = match.index + match[0].length;
    if (!filters.includes(canonical)) filters.push(canonical);
  }
  text += query.slice(last);
  return { text: text.trimStart(), filters };
}

export function joinMailQuery(text: string, filters: string[]): string {
  if (filters.length === 0) return text;
  return text ? `${text} ${filters.join(' ')}` : filters.join(' ');
}

/**
 * True when the query is only Unread, Starred or Has attachment, with nothing
 * typed: the list then stays on the folder it shows.
 */
export function isFilterOnlyQuery(query: string): boolean {
  const { text, filters } = splitMailQuery(query);
  return text.trim() === '' && filters.length > 0 && !filters.includes(anywhereFilter.operator);
}
