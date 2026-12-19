import {
  ALL_SCOPE_PREVIEW_LIMIT,
  UNIFIED_SEARCH_SCOPES,
  buildOnlineMailQuery,
  formatRemoteSearchSummary,
  fromRecentSearchScope,
  hasEffectiveSearchQuery,
  parseOfflineMailQuery,
  resolveDefaultSearchScope,
  splitHighlightedText,
  toRecentSearchScope,
  type MailRemoteSearchResult,
} from './search-query';

describe('Unified Search pure query & highlight engine', () => {
  it('exposes only Wave 1 shipped scopes (All, Email, Contacts) and maps active App routes cleanly', () => {
    expect(UNIFIED_SEARCH_SCOPES).toEqual(['all', 'email', 'contacts']);
    expect(ALL_SCOPE_PREVIEW_LIMIT).toBe(5);

    expect(resolveDefaultSearchScope('email')).toBe('email');
    expect(resolveDefaultSearchScope('contacts')).toBe('contacts');
    expect(resolveDefaultSearchScope('calendar')).toBe('all');
    expect(resolveDefaultSearchScope('tasks')).toBe('all');
    expect(resolveDefaultSearchScope('drive')).toBe('all');
    expect(resolveDefaultSearchScope('notes')).toBe('all');
    expect(resolveDefaultSearchScope('settings')).toBe('all');

    expect(toRecentSearchScope('email')).toBe('mail');
    expect(toRecentSearchScope('contacts')).toBe('contacts');
    expect(toRecentSearchScope('all')).toBe('all');

    expect(fromRecentSearchScope('mail')).toBe('email');
    expect(fromRecentSearchScope('contacts')).toBe('contacts');
    expect(fromRecentSearchScope('all')).toBe('all');
    expect(fromRecentSearchScope('notes')).toBe('all');
  });

  it('composes online Email queries with typed operators and filter chips without duplicating operators', () => {
    expect(
      buildOnlineMailQuery('invoice from:alice@example.com', {
        unread: true,
        starred: true,
        hasAttachment: true,
      }),
    ).toBe('invoice from:alice@example.com is:unread is:flagged has:attachments');

    // Deduplicates operators already typed by the user (including has:attachment alias)
    expect(
      buildOnlineMailQuery('from:alice is:unread has:attachment quarterly', {
        unread: true,
        starred: false,
        hasAttachment: true,
      }),
    ).toBe('from:alice is:unread has:attachment quarterly');

    // Allows filter-only Email queries with no free text
    expect(
      buildOnlineMailQuery('   ', {
        unread: true,
        starred: false,
        hasAttachment: false,
      }),
    ).toBe('is:unread');
  });

  it('parses offline Email typed operators cleanly alongside filter chip flags', () => {
    const parsed = parseOfflineMailQuery('from:alice@example.com is:unread is:flagged has:attachment budget', {
      unread: false,
      starred: false,
      hasAttachment: false,
    });
    expect(parsed).toEqual({
      textQuery: 'alice@example.com budget',
      unreadOnly: true,
      starredOnly: true,
      hasAttachmentsOnly: true,
      fromFilter: 'alice@example.com',
    });

    const chipOnly = parseOfflineMailQuery('receipt', {
      unread: true,
      starred: true,
      hasAttachment: true,
    });
    expect(chipOnly).toEqual({
      textQuery: 'receipt',
      unreadOnly: true,
      starredOnly: true,
      hasAttachmentsOnly: true,
      fromFilter: null,
    });
  });

  it('determines whether an effective search query is active per scope', () => {
    const emptyMail = { unread: false, starred: false, hasAttachment: false };
    const unreadMail = { unread: true, starred: false, hasAttachment: false };

    expect(hasEffectiveSearchQuery('   ', 'all', emptyMail)).toBe(false);
    expect(hasEffectiveSearchQuery('   ', 'email', emptyMail)).toBe(false);
    expect(hasEffectiveSearchQuery('   ', 'email', unreadMail)).toBe(true);
    expect(hasEffectiveSearchQuery('   ', 'contacts', emptyMail)).toBe(false);
    expect(hasEffectiveSearchQuery('maya', 'contacts', emptyMail)).toBe(true);
  });

  it('splits HighlightedText by Unicode code points safely (including emojis and empty/out-of-bounds spans)', () => {
    expect(splitHighlightedText(null)).toEqual([]);
    expect(
      splitHighlightedText({ text: 'Semantic match with no spans', spans: [] }),
    ).toEqual([{ text: 'Semantic match with no spans', highlighted: false }]);

    // Emoji "🎉" is 2 UTF-16 code units but 1 Unicode code point (offset 0..1)
    expect(
      splitHighlightedText({
        text: '🎉 Invoice Q4',
        spans: [
          { start: 2, end: 9 },
          { start: 10, end: 99 },
        ],
      }),
    ).toEqual([
      { text: '🎉 ', highlighted: false },
      { text: 'Invoice', highlighted: true },
      { text: ' ', highlighted: false },
      { text: 'Q4', highlighted: true },
    ]);
  });

  it('formats POST /api/v1/mail/search/remote summaries and per-account problem messages', () => {
    const emptyResult: MailRemoteSearchResult = {
      accounts: [{ account_id: 'acc_1', account_name: 'Work', matched: 0, hydrated: 0, status: 'searched' }],
      matched: 0,
      hydrated: 0,
      already_local: 0,
      limit: 50,
      limited: false,
    };
    expect(formatRemoteSearchSummary(emptyResult)).toEqual({
      summary: 'Nothing else on the server matches this search.',
      problems: [],
    });

    const limitedHydrated: MailRemoteSearchResult = {
      accounts: [
        { account_id: 'acc_1', account_name: 'Work', matched: 62, hydrated: 50, status: 'searched' },
        { account_id: 'acc_2', account_name: 'Personal', matched: 0, hydrated: 0, status: 'auth_failed' },
        { account_id: 'acc_3', account_name: 'Legacy', matched: 0, hydrated: 0, status: 'charset_unsupported' },
      ],
      matched: 62,
      hydrated: 50,
      already_local: 0,
      limit: 50,
      limited: true,
    };
    const formatted = formatRemoteSearchSummary(limitedHydrated);
    expect(formatted.summary).toContain('The server found 62 matches.');
    expect(formatted.summary).toContain('Downloaded 50 older messages into Outpost.');
    expect(formatted.summary).toContain('at most 50');
    expect(formatted.problems).toEqual([
      {
        id: 'acc_2',
        text: 'Personal: sign-in failed. Reconnect the account in Settings.',
      },
      {
        id: 'acc_3',
        text: 'Legacy: this server can only search English letters and numbers.',
      },
    ]);
  });
});
