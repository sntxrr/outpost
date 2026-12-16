import { QueryClient } from '@tanstack/react-query';
import { describe, expect, it } from 'vitest';
import { validateMailSearch } from './search-query';
import {
  applyMailViewCounts,
  isFolderRoleEligibleForMailViews,
  isMailViewOverrideTarget,
  mailViewKeepsMovedRows,
  mailViewNavBadge,
  mailViewUnreadCount,
  mailViewsKey,
  parseMailViewCounts,
  type MailViewResource,
} from './views-api';
import {
  mailViewsExpandedStorageKey,
  readMailViewsExpanded,
  writeMailViewsExpanded,
} from './views-nav';
import { resolveMembershipStates } from './views-picker';
import {
  buildVIPEmailSet,
  findVIPsMatchingEmail,
  isAddressVIP,
  isRowVIPSender,
  normalizeVIPEmail,
  resolveReadingPaneVIPAddress,
  resolveVIPTargetAddresses,
  type MailVIPResource,
} from './vips-api';

describe('Mail Views helpers', () => {
  it('computes App Drawer unread indicators honoring badge_mode and grouping', () => {
    const view: Pick<MailViewResource, 'unread_messages' | 'unread_conversations'> = {
      unread_messages: 120,
      unread_conversations: 4,
    };
    expect(mailViewUnreadCount(view, true)).toBe(4);
    expect(mailViewUnreadCount(view, false)).toBe(120);

    expect(mailViewNavBadge(0, 'dot')).toEqual({ kind: 'none' });
    expect(mailViewNavBadge(0, 'count')).toEqual({ kind: 'none' });
    expect(mailViewNavBadge(4, 'off')).toEqual({ kind: 'none' });
    expect(mailViewNavBadge(4, 'dot')).toEqual({ kind: 'dot', ariaLabel: '4 unread' });
    expect(mailViewNavBadge(4, 'count')).toEqual({ kind: 'count', text: '4', ariaLabel: '4 unread' });
    expect(mailViewNavBadge(120, 'count')).toEqual({ kind: 'count', text: '99+', ariaLabel: '120 unread' });
  });

  it('identifies override-capable non-VIP views and eligible folder roles', () => {
    expect(isMailViewOverrideTarget({ id: 'invites', supports_overrides: true })).toBe(true);
    expect(isMailViewOverrideTarget({ id: 'notifications', supports_overrides: true })).toBe(true);
    expect(isMailViewOverrideTarget({ id: 'newsletters', supports_overrides: true })).toBe(true);
    expect(isMailViewOverrideTarget({ id: 'purchases', supports_overrides: true })).toBe(true);
    expect(isMailViewOverrideTarget({ id: 'mrl_01234567-89ab-cdef-0123-456789abcdef', supports_overrides: true })).toBe(true);
    expect(isMailViewOverrideTarget({ id: 'vip', supports_overrides: true })).toBe(false);
    expect(isMailViewOverrideTarget({ id: 'vip', supports_overrides: false })).toBe(false);
    expect(isMailViewOverrideTarget({ id: 'invites', supports_overrides: false })).toBe(false);

    expect(isFolderRoleEligibleForMailViews(undefined)).toBe(true);
    expect(isFolderRoleEligibleForMailViews('inbox')).toBe(true);
    expect(isFolderRoleEligibleForMailViews('')).toBe(false);
    expect(isFolderRoleEligibleForMailViews('archive')).toBe(false);
    expect(isFolderRoleEligibleForMailViews('snoozed')).toBe(false);
    expect(isFolderRoleEligibleForMailViews('trash')).toBe(false);
    expect(isFolderRoleEligibleForMailViews('spam')).toBe(false);
    expect(isFolderRoleEligibleForMailViews('drafts')).toBe(false);
    expect(isFolderRoleEligibleForMailViews('sent')).toBe(false);
  });

  it('keeps moved rows in a Mail View only when the destination is still in its folder scope', () => {
    const rule = 'mrl_01234567-89ab-cdef-0123-456789abcdef';
    const receipts = { id: 'mfl_receipts', role: '' };
    const other = { id: 'mfl_other', role: '' };
    const archive = { id: 'mfl_archive', role: 'archive' };
    const trash = { id: 'mfl_trash', role: 'trash' };
    const movesToReceipts = [{ type: 'move_to_folder', folder_id: 'mfl_receipts' }];
    const archives = [{ type: 'archive' }];

    // Built-in views show Inbox mail only.
    expect(mailViewKeepsMovedRows('newsletters', 'move_to_inbox', undefined, undefined)).toBe(true);
    expect(mailViewKeepsMovedRows('newsletters', 'archive', undefined, undefined)).toBe(false);
    expect(mailViewKeepsMovedRows('newsletters', 'move', receipts, undefined)).toBe(false);

    // A Rule-backed view also shows the folder its rule files mail into.
    expect(mailViewKeepsMovedRows(rule, 'move', receipts, movesToReceipts)).toBe(true);
    expect(mailViewKeepsMovedRows(rule, 'move', other, movesToReceipts)).toBe(false);
    expect(mailViewKeepsMovedRows(rule, 'archive', undefined, movesToReceipts)).toBe(false);
    expect(mailViewKeepsMovedRows(rule, 'archive', undefined, archives)).toBe(true);
    expect(mailViewKeepsMovedRows(rule, 'move', archive, archives)).toBe(true);
    expect(mailViewKeepsMovedRows(rule, 'move', trash, archives)).toBe(false);
    expect(mailViewKeepsMovedRows(rule, 'trash', undefined, archives)).toBe(false);

    // Without the rule loaded the rows leave; the refetch restores any that stayed.
    expect(mailViewKeepsMovedRows(rule, 'move', receipts, undefined)).toBe(false);
    // A move into Inbox keeps rows in every view, with or without the rule loaded.
    const inbox = { id: 'mfl_inbox', role: 'inbox' };
    expect(mailViewKeepsMovedRows('newsletters', 'move', inbox, undefined)).toBe(true);
    expect(mailViewKeepsMovedRows(rule, 'move', inbox, undefined)).toBe(true);
  });

  it('parses and patches mail.counts_updated.views in place for both enabled and include_hidden caches', () => {
    expect(parseMailViewCounts(null)).toBeNull();
    expect(parseMailViewCounts([])).toBeNull();
    expect(parseMailViewCounts([{ view_id: '', unread_messages: 1, unread_conversations: 1 }])).toBeNull();
    expect(
      parseMailViewCounts([
        { view_id: 'invites', unread_messages: 2, unread_conversations: 1 },
        { view_id: 'bad', unread_messages: -1, unread_conversations: 0 },
      ]),
    ).toEqual([{ view_id: 'invites', unread_messages: 2, unread_conversations: 1 }]);

    const queryClient = new QueryClient();
    const userID = 'usr_test';
    const seed: MailViewResource[] = [
      {
        id: 'invites',
        kind: 'builtin',
        name: 'Invites',
        hidden: false,
        supports_overrides: true,
        unread_messages: 0,
        unread_conversations: 0,
      },
      {
        id: 'newsletters',
        kind: 'builtin',
        name: 'Newsletters',
        hidden: true,
        supports_overrides: true,
        unread_messages: 5,
        unread_conversations: 3,
      },
    ];
    queryClient.setQueryData(mailViewsKey(userID, false), [seed[0]]);
    queryClient.setQueryData(mailViewsKey(userID, true), seed);

    expect(
      applyMailViewCounts(queryClient, userID, [
        { view_id: 'invites', unread_messages: 4, unread_conversations: 2 },
        { view_id: 'newsletters', unread_messages: 1, unread_conversations: 1 },
      ]),
    ).toBe(true);

    expect(queryClient.getQueryData<MailViewResource[]>(mailViewsKey(userID, false))).toEqual([
      expect.objectContaining({ id: 'invites', unread_messages: 4, unread_conversations: 2 }),
    ]);
    expect(queryClient.getQueryData<MailViewResource[]>(mailViewsKey(userID, true))).toEqual([
      expect.objectContaining({ id: 'invites', unread_messages: 4, unread_conversations: 2 }),
      expect.objectContaining({ id: 'newsletters', unread_messages: 1, unread_conversations: 1 }),
    ]);
  });

  it('resolves all, some, none, loading, and unknown membership states for Mail Views picker targets', () => {
    const views = [{ id: 'invites' }, { id: 'notifications' }, { id: 'newsletters' }];
    const states = resolveMembershipStates(views, [
      { status: 'ready', views: ['invites', 'notifications'] },
      { status: 'ready', views: ['invites'] },
    ]);
    expect(states.get('invites')).toBe('all');
    expect(states.get('notifications')).toBe('some');
    expect(states.get('newsletters')).toBe('none');

    // While detail queries are loading, non-active views report 'loading' (blocking premature Enter),
    // while the currently active view is already known to contain all selected rows ('all').
    const pendingStates = resolveMembershipStates(views, [{ status: 'loading' }], {
      totalRows: 1,
      activeMailViewID: 'newsletters',
    });
    expect(pendingStates.get('newsletters')).toBe('all');
    expect(pendingStates.get('invites')).toBe('loading');
    expect(pendingStates.get('notifications')).toBe('loading');

    // When a selection exceeds the sampled count, unverified uniform views report 'unknown' instead of guessing,
    // while provably mixed views still report 'some' and the active view remains 'all'.
    const truncatedStates = resolveMembershipStates(
      views,
      [
        { status: 'ready', views: ['invites', 'notifications'] },
        { status: 'ready', views: ['invites'] },
      ],
      { totalRows: 60, activeMailViewID: 'newsletters' },
    );
    expect(truncatedStates.get('newsletters')).toBe('all');
    expect(truncatedStates.get('notifications')).toBe('some');
    expect(truncatedStates.get('invites')).toBe('unknown');

    // Failed detail fetches also report 'unknown' rather than falsely guessing 'none'.
    const erroredStates = resolveMembershipStates(views, [{ status: 'error' }], { totalRows: 1 });
    expect(erroredStates.get('invites')).toBe('unknown');
  });

  it('persists collapsible Views section state in localStorage per user, expanded by default', () => {
    const store = new Map<string, string>();
    const originalWindow = globalThis.window;
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      value: {
        localStorage: {
          getItem: (k: string) => store.get(k) ?? null,
          setItem: (k: string, v: string) => store.set(k, v),
        },
      },
    });
    try {
      expect(readMailViewsExpanded('usr_a')).toBe(true);
      writeMailViewsExpanded('usr_a', false);
      expect(store.get(mailViewsExpandedStorageKey('usr_a'))).toBe('false');
      expect(readMailViewsExpanded('usr_a')).toBe(false);
      expect(readMailViewsExpanded('usr_b')).toBe(true);
      writeMailViewsExpanded('usr_a', true);
      expect(readMailViewsExpanded('usr_a')).toBe(true);
    } finally {
      Object.defineProperty(globalThis, 'window', { configurable: true, value: originalWindow });
    }
  });

  it('validates ?mail_view= search params for Built-in and Rule-backed Mail View jumps', () => {
    expect(validateMailSearch({ mail_view: 'vip' }).mail_view).toBe('vip');
    expect(validateMailSearch({ mail_view: 'invites' }).mail_view).toBe('invites');
    expect(validateMailSearch({ mail_view: 'purchases' }).mail_view).toBe('purchases');
    expect(validateMailSearch({ mail_view: 'mrl_01234567-89ab-cdef-0123-456789abcdef' }).mail_view).toBe(
      'mrl_01234567-89ab-cdef-0123-456789abcdef',
    );
    expect(validateMailSearch({ mail_view: '../bad' }).mail_view).toBeUndefined();
    expect(validateMailSearch({ mail_view: '' }).mail_view).toBeUndefined();
  });
});

describe('Mail VIP helpers', () => {
  const contactVIP: MailVIPResource = {
    id: 'mvp_01950000-0000-7000-8000-000000000001',
    kind: 'contact',
    contact_id: 'cnt_01950000-0000-7000-8000-000000000001',
    display_name: 'Ada Lovelace',
    emails: ['ada@work.example', 'ada@home.example'],
    created_at: '2026-12-15T00:00:00Z',
  };
  const rawVIP: MailVIPResource = {
    id: 'mvp_01950000-0000-7000-8000-000000000002',
    kind: 'email',
    email_address: 'ceo@partner.example',
    display_name: 'ceo@partner.example',
    emails: ['ceo@partner.example'],
    created_at: '2026-12-15T00:00:00Z',
  };

  it('normalizes VIP email addresses and builds a lowercase lookup set', () => {
    expect(normalizeVIPEmail('  ADA@Work.Example  ')).toBe('ada@work.example');
    const set = buildVIPEmailSet({
      items: [contactVIP, rawVIP],
      resolved_emails: ['ada@work.example', 'ada@home.example', 'ceo@partner.example'],
    });
    expect(isAddressVIP(set, 'ADA@HOME.EXAMPLE')).toBe(true);
    expect(isAddressVIP(set, 'ceo@partner.example')).toBe(true);
    expect(isAddressVIP(set, 'nobody@example.com')).toBe(false);
    expect(isAddressVIP(set, null)).toBe(false);
  });

  it('matches VIP rows by address and resolves unique sender targets for bulk and reading-pane toggles', () => {
    expect(findVIPsMatchingEmail([contactVIP, rawVIP], 'ADA@work.example').map((v) => v.id)).toEqual([
      contactVIP.id,
    ]);
    const set = buildVIPEmailSet({
      items: [contactVIP, rawVIP],
      resolved_emails: ['ada@work.example', 'ada@home.example', 'ceo@partner.example'],
    });
    expect(isRowVIPSender({ senderEmails: ['other@example.com', 'Ada@Work.Example'] }, set)).toBe(true);
    expect(isRowVIPSender({ senderEmails: ['other@example.com'] }, set)).toBe(false);
    expect(isRowVIPSender({ folderRole: 'sent', senderEmails: ['ada@work.example'] }, set)).toBe(false);
    expect(isRowVIPSender({ folderRole: 'drafts', senderEmails: ['ada@work.example'] }, set)).toBe(false);

    expect(
      resolveVIPTargetAddresses([
        { id: 'msg_1', senderEmails: ['Ada@Work.Example', 'ada@work.example'] },
        { id: 'msg_2', senderEmails: ['  boss@corp.example  '] },
        { id: 'drf_1', senderEmails: ['draft@example.com'] },
        { id: 'msg_3', folderRole: 'sent', senderEmails: ['me@example.com'] },
        { id: 'msg_4', senderEmails: [] },
      ]),
    ).toEqual(['ada@work.example', 'boss@corp.example']);

    expect(
      resolveReadingPaneVIPAddress(
        [
          { from: { address: 'me@example.com' }, is_sent: true, is_draft: false },
          { from: { address: 'ada@work.example' }, is_sent: false, is_draft: false },
          { from: { address: 'draft@example.com' }, is_draft: true },
        ],
        { address: 'fallback@example.com' },
        new Set(['me@example.com']),
      ),
    ).toBe('ada@work.example');
    // Multi-sender thread: when an older participant is VIP and a newer participant is not,
    // both list and reading-pane resolvers target the VIP sender so menus agree with the crown.
    expect(
      resolveVIPTargetAddresses(
        [{ id: 'thr_1', senderEmails: ['bob@other.example', 'ada@work.example'] }],
        'inbox',
        new Set(['me@example.com']),
        set,
      ),
    ).toEqual(['ada@work.example']);
    expect(
      resolveReadingPaneVIPAddress(
        [
          { from: { address: 'bob@other.example' }, is_sent: false, is_draft: false },
          { from: { address: 'ada@work.example' }, is_sent: false, is_draft: false },
        ],
        { address: 'bob@other.example' },
        new Set(['me@example.com']),
        set,
      ),
    ).toBe('ada@work.example');

    // Self-only messages never offer to mark the user's own address as VIP.
    expect(
      resolveVIPTargetAddresses(
        [{ id: 'msg_self', senderEmails: ['me@example.com'] }],
        'inbox',
        new Set(['me@example.com']),
      ),
    ).toEqual([]);
    expect(
      resolveReadingPaneVIPAddress(
        [{ from: { address: 'me@example.com' }, is_sent: false, is_draft: false }],
        { address: 'me@example.com' },
        new Set(['me@example.com']),
      ),
    ).toBeNull();
    expect(resolveReadingPaneVIPAddress([], { address: 'Fallback@Example.com' })).toBe('fallback@example.com');
  });
});
