import { skipToken, useInfiniteQuery } from '@tanstack/react-query';
import { useLocation, useNavigate } from '@tanstack/react-router';
import { ListFilter, Paperclip, Pin, Star } from 'lucide-react';
import { useEffect, useMemo, useState, type CSSProperties, type LiHTMLAttributes } from 'react';
import type { MailAccount } from './api';
import type { MailSelection } from './unified-nav';
import { HighlightedTextView } from '../components/ui/highlighted-text';
import { IconButton } from '../components/ui/icon-button';
import { Popover } from '../components/ui/popover';
import { useDateTimePreferences } from '../lib/date-time';
import {
  hasCanonicalOperator,
  toggleOperatorToken,
} from '../shell/search-operators';
import { MailRemoteSearch } from './remote-search';
import { MailListEnd } from './list-end';
import { formatShortDate } from './format';
import { MailSenderAvatar, resolveSenderPhoto, type MailDensity, type SenderPhoto } from './sender-avatar';
import {
  anywhereFilter,
  popoverFilters,
  searchMailRequest,
  splitMailQuery,
  validateMailSearch,
  type MailSearchHit,
} from './search-query';
import './search.css';

export {
  isFilterOnlyQuery,
  joinMailQuery,
  searchMailRequest,
  splitMailQuery,
  validateMailSearch,
  type MailPhoneScreen,
  type MailSearchHit,
} from './search-query';

/**
 * The search operators that keep a filter on the list the User is looking
 * at: '' for All Mail, which every search already covers, and null for
 * Snoozed and Scheduled, which search cannot name.
 */
export function mailListScope(selection: MailSelection, accounts: MailAccount[]): string | null {
  if (selection.kind === 'folder') return `folder:${selection.id}`;
  if (selection.kind === 'scheduled' || selection.kind === 'follow_ups' || selection.kind === 'mail_view') return null;
  switch (selection.id) {
    case 'all_inboxes': {
      const included = accounts.filter((a) => a.include_in_all_inboxes);
      const narrowed = included.length > 0 && included.length < accounts.length;
      return ['in:inbox', ...(narrowed ? included.map((a) => `account:${a.id}`) : [])].join(' ');
    }
    case 'flagged': return 'is:flagged';
    case 'drafts': return 'in:drafts';
    case 'sent': return 'in:sent';
    case 'all_mail': return '';
    default: return null;
  }
}

/** Runs the Email search for the query once typing pauses. */
export function useMailSearch(userID: string, query: string) {
  const { timezone } = useDateTimePreferences(userID);
  const q = query.trim();
  const [settled, setSettled] = useState(q);
  useEffect(() => {
    const timer = window.setTimeout(() => setSettled(q), 180);
    return () => window.clearTimeout(timer);
  }, [q]);
  const ready = q !== '' && q === settled;
  const results = useInfiniteQuery({
    queryKey: ['mail', userID, 'search', settled, timezone],
    initialPageParam: undefined as string | undefined,
    queryFn: ready
      ? ({ pageParam, signal }) => searchMailRequest({ q: settled, timezone, cursor: pageParam }, signal)
      : skipToken,
    getNextPageParam: (page) => page.next_cursor ?? undefined,
  });
  const hits = useMemo(
    () => (ready ? results.data?.pages.flatMap((page) => page.items ?? []) ?? [] : []),
    [ready, results.data],
  );
  return {
    active: q !== '',
    ready,
    query: settled,
    hits,
    total: ready ? results.data?.pages[0]?.total_count : undefined,
    results,
  };
}

export type MailSearchState = ReturnType<typeof useMailSearch>;

/**
 * The Filter button: Unread, Starred and Has attachment, plus Include Trash
 * and Spam while a search is running.
 */
export function MailFilterButton({ value, onChange }: { value: string; onChange: (value: string) => void }) {
  const searching = splitMailQuery(value).text.trim() !== '' || hasCanonicalOperator(value, anywhereFilter.operator, 'mail');
  const options = searching ? [...popoverFilters, anywhereFilter] : popoverFilters;
  const set = options.filter(({ operator }) => hasCanonicalOperator(value, operator, 'mail')).length;
  return (
    <Popover
      label="Filter"
      testID="mail-filter"
      className="mail-filter-popover"
      align="end"
      trigger={(
        <IconButton
          icon={ListFilter}
          label="Filter"
          aria-description={set > 0 ? (set === 1 ? '1 filter in use' : `${set} filters in use`) : undefined}
          className="mail-filter-trigger"
          data-active={set > 0 || undefined}
        />
      )}
    >
      <fieldset className="mail-filter-options">
        <legend className="sr-only">Search filters</legend>
        {options.map(({ operator, label }) => (
          <label key={operator} className="mail-filter-option">
            <input
              type="checkbox"
              name="filter"
              value={operator}
              checked={hasCanonicalOperator(value, operator, 'mail')}
              onChange={() => onChange(toggleOperatorToken(value, operator, 'mail'))}
            />
            <span>{label}</span>
          </label>
        ))}
      </fieldset>
    </Popover>
  );
}

function senderLabel(hit: MailSearchHit): string {
  return hit.from?.name?.trim() || hit.from?.address?.trim() || 'Unknown sender';
}

/** The Email search results that replace the message list while a search is active. */
export function MailSearchResults({
  search,
  scope = 'all',
  selectedID,
  selecting = false,
  density = 'compact',
  showAccountTag = false,
  accountsByID,
  senderPhotos,
  getRowProps,
  onSelect,
}: {
  search: MailSearchState;
  /**
   * 'list' when filters narrow the list on screen, so rows leave out their
   * folder; 'all mail' when filters had to widen to all mail, which the count
   * says; 'all' for a typed search.
   */
  scope?: 'list' | 'all mail' | 'all';
  selectedID: string | null;
  selecting?: boolean;
  density?: MailDensity;
  showAccountTag?: boolean;
  accountsByID?: ReadonlyMap<string, MailAccount>;
  senderPhotos?: ReadonlyMap<string, SenderPhoto>;
  getRowProps?: (hit: MailSearchHit) => LiHTMLAttributes<HTMLLIElement>;
  onSelect: (id: string) => void;
}) {
  const { results, hits, total, ready } = search;
  const dateTimePrefs = useDateTimePreferences();
  const navigate = useNavigate();
  const routeQ = useLocation({
    select: (location) => {
      const q = (location.search as Record<string, unknown>).q;
      return typeof q === 'string' ? q : '';
    },
  });
  const quickFilters = scope === 'list' && !hasCanonicalOperator(routeQ, anywhereFilter.operator, 'mail')
    ? popoverFilters
    : [...popoverFilters, anywhereFilter];

  const toggleQuickFilter = (operator: string) => {
    const nextQ = toggleOperatorToken(routeQ, operator, 'mail').trim();
    void navigate({
      to: '/mail',
      search: (previous) => ({ ...validateMailSearch(previous as Record<string, unknown>), q: nextQ || undefined }),
      replace: true,
      resetScroll: false,
    });
  };

  const quickChipStrip = (
    <div className="mail-search-chips" role="group" aria-label="Mail search filters" data-testid="mail-search-chips">
      {quickFilters.map(({ operator, label }) => {
        const active = hasCanonicalOperator(routeQ, operator, 'mail');
        return (
          <button
            key={operator}
            type="button"
            className="mail-search-chip"
            aria-pressed={active}
            onClick={() => toggleQuickFilter(operator)}
          >
            {label}
          </button>
        );
      })}
    </div>
  );

  if (!ready || results.isPending) {
    return (
      <div className="mail-message-list-scroll" data-testid="mail-search-results">
        {quickChipStrip}
        <div className="mail-list-empty" role="status"><p>Searching Mail…</p></div>
      </div>
    );
  }
  // Only with nothing loaded: when a later page fails, the matches stay and
  // the end of the list offers Try again.
  if (results.isError && !results.data) {
    return (
      <div className="mail-message-list-scroll" data-testid="mail-search-results">
        {quickChipStrip}
        <div className="mail-list-empty" role="alert"><p>Could not search Mail.</p></div>
      </div>
    );
  }
  return (
    <div className="mail-message-list-scroll" data-testid="mail-search-results">
      {quickChipStrip}
      {hits.length === 0
        ? (
          <div className="mail-list-empty" role="status">
            <p>{scope === 'list' ? 'No messages here match these filters.' : 'No messages match this search.'}</p>
          </div>
        )
        : (
          <p className="mail-search-count" role="status">
            {total === 1 ? '1 matching message' : `${total ?? hits.length} matching messages`}
            {scope === 'all mail' && ' in all mail'}
          </p>
        )}
      {hits.length > 0 && (
        <ul className="mail-message-list" role="list" data-density={density} data-selecting={selecting ? '' : undefined}>
          {hits.map((hit) => {
            const isDraft = hit.id.startsWith('drf_');
            const msgAccount = accountsByID?.get(hit.account_id);
            const senderPhoto = density === 'comfortable'
              ? resolveSenderPhoto(senderPhotos, hit.from?.address, hit.id)
              : undefined;
            const meta = (
              <span className="mail-row-meta">
                {hit.is_pinned && <Pin size={13} strokeWidth={1.75} className="mail-pin-icon" aria-label="Pinned" />}
                {hit.is_flagged && <Star size={13} strokeWidth={1.75} className="mail-flag-icon" aria-label="Starred" />}
                {hit.has_attachments && <Paperclip size={13} strokeWidth={1.75} aria-label="Has attachment" />}
                <time dateTime={hit.received_at}>{formatShortDate(hit.received_at, dateTimePrefs)}</time>
              </span>
            );
            const subject = (
              <span className="mail-row-subject">
                {hit.subject_highlight.text
                  ? <bdi><HighlightedTextView value={hit.subject_highlight} /></bdi>
                  : '(No subject)'}
              </span>
            );
            const snippet = hit.excerpt
              ? <span className="mail-row-snippet"><bdi><HighlightedTextView value={hit.excerpt} /></bdi></span>
              : hit.snippet ? <span className="mail-row-snippet">{hit.snippet}</span> : null;
            const folder = hit.folder_name && scope !== 'list'
              ? <span className="mail-search-folder"><bdi>{hit.folder_name}</bdi></span>
              : null;
            return (
              <li
                key={hit.id}
                className="mail-row-item"
                data-row-id={hit.id}
                {...(!isDraft ? getRowProps?.(hit) : undefined)}
              >
                <button
                  type="button"
                  className="mail-message-row"
                  data-selection-row=""
                  data-message-id={hit.id}
                  data-unread={hit.is_read ? 'false' : 'true'}
                  aria-current={selectedID === hit.id ? 'true' : undefined}
                  onClick={() => onSelect(hit.id)}
                >
                  {showAccountTag && msgAccount && (
                    <>
                      <span
                        className="mail-account-tag"
                        style={{ '--mail-account-color': msgAccount.color } as CSSProperties}
                        title={msgAccount.name}
                        aria-hidden="true"
                      />
                      <span className="sr-only">{msgAccount.name}, </span>
                    </>
                  )}
                  {density === 'comfortable' ? (
                    <>
                      <span className="mail-row-lead">
                        <MailSenderAvatar sender={hit.from} photo={senderPhoto} />
                      </span>
                      <span className="mail-row-body">
                        <span className="mail-row-top">
                          <span className="mail-row-sender">
                            <bdi>{senderLabel(hit)}</bdi>
                          </span>
                          {meta}
                        </span>
                        {subject}
                        {snippet}
                        {folder}
                      </span>
                    </>
                  ) : (
                    <>
                      <span className="mail-row-top">
                        <span className="mail-row-sender">
                          <bdi>{senderLabel(hit)}</bdi>
                        </span>
                        {meta}
                      </span>
                      {subject}
                      {snippet}
                      {folder}
                    </>
                  )}
                </button>
              </li>
            );
          })}
        </ul>
      )}
      {(hits.length > 0 || results.hasNextPage) && (
        <MailListEnd
          list={results}
          loading="Loading more matches…"
          end={(results.data?.pages.length ?? 0) > 1 ? 'No more matches' : undefined}
        />
      )}
      {/* Always last and always mounted here, so its summary stays put when
          the search finds messages and the empty state becomes a list. Keyed
          by the query, so a new search starts with a fresh button. */}
      <MailRemoteSearch key={search.query} query={search.query} onFound={() => void results.refetch()} />
    </div>
  );
}

/** What the /mail route hands the Mail page from its address bar. */
export interface MailSearchLink {
  query: string;
  onQueryChange: (query: string) => void;
  openMessageID?: string;
  onMessageOpened: () => void;
}
