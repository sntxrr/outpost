import { QueryClient } from '@tanstack/react-query';
import { describe, expect, it } from 'vitest';
import type { MailFolder } from './api';
import {
  buildMovePickerOptions,
  clearCachedMoveSuggestions,
  folderSuggestionReasonLabel,
  mailMoveRecentsKey,
  recordCachedRecentMoveFolder,
  resolveMovePickerActiveIndex,
  splitSuggestionRowIDs,
  type MailFolderSuggestion,
} from './move-suggestions-api';

function makeFolder(overrides: Partial<MailFolder> = {}): MailFolder {
  return {
    id: 'mfl_1',
    account_id: 'mac_a',
    imap_name: 'Projects',
    display_name: 'Projects',
    delimiter: '/',
    selectable: true,
    unread_count: 0,
    total_count: 0,
    ...overrides,
  };
}

const folders: MailFolder[] = [
  makeFolder({ id: 'mfl_inbox', imap_name: 'INBOX', display_name: 'Inbox', role: 'inbox' }),
  makeFolder({ id: 'mfl_archive', imap_name: 'Archive', display_name: 'Archive', role: 'archive' }),
  makeFolder({ id: 'mfl_trash', imap_name: 'Trash', display_name: 'Trash', role: 'trash' }),
  makeFolder({ id: 'mfl_sent', imap_name: 'Sent', display_name: 'Sent', role: 'sent' }),
  makeFolder({ id: 'mfl_drafts', imap_name: 'Drafts', display_name: 'Drafts', role: 'drafts' }),
  makeFolder({ id: 'mfl_snoozed', imap_name: 'Snoozed', display_name: 'Snoozed', role: 'snoozed' }),
  makeFolder({ id: 'mfl_bills', imap_name: 'Bills', display_name: 'Bills' }),
  makeFolder({ id: 'mfl_clients', imap_name: 'Clients', display_name: 'Clients' }),
  makeFolder({ id: 'mfl_projects', imap_name: 'Projects', display_name: 'Projects' }),
  makeFolder({ id: 'mfl_receipts', imap_name: 'Receipts', display_name: 'Receipts' }),
  makeFolder({ id: 'mfl_travel', imap_name: 'Travel', display_name: 'Travel' }),
  makeFolder({ id: 'mfl_work', imap_name: 'Work', display_name: 'Work' }),
];

describe('folderSuggestionReasonLabel', () => {
  it('maps every API reason code to its muted UI tag label', () => {
    expect(folderSuggestionReasonLabel('same_subject')).toBe('Same subject');
    expect(folderSuggestionReasonLabel('mailing_list')).toBe('Mailing list');
    expect(folderSuggestionReasonLabel('sender')).toBe('Sender');
    expect(folderSuggestionReasonLabel('domain')).toBe('Domain');
  });
});

describe('buildMovePickerOptions', () => {
  it('orders Suggested -> Recent -> Other -> New folder and deduplicates Recent against Suggested', () => {
    const suggested: MailFolderSuggestion[] = [
      { folder_id: 'mfl_receipts', reason: 'same_subject' },
      { folder_id: 'mfl_projects', reason: 'sender' },
      { folder_id: 'mfl_archive', reason: 'domain' }, // system folder: excluded from Suggested
    ];
    const recentIDs = ['mfl_receipts', 'mfl_bills', 'mfl_clients', 'mfl_travel', 'mfl_work'];

    const options = buildMovePickerOptions({
      folders,
      accountID: 'mac_a',
      excludeFolderID: 'mfl_inbox',
      excludeRole: 'inbox',
      query: '',
      suggested,
      recentIDs,
    });

    const suggestedOpts = options.filter((o) => o.kind === 'folder' && o.section === 'suggested');
    const recentOpts = options.filter((o) => o.kind === 'folder' && o.section === 'recent');
    const otherOpts = options.filter((o) => o.kind === 'folder' && o.section === 'other');

    expect(suggestedOpts.map((o) => o.kind === 'folder' && [o.folder.id, o.reason])).toEqual([
      ['mfl_receipts', 'same_subject'],
      ['mfl_projects', 'sender'],
    ]);
    // Receipts was deduplicated out of Recent; up to 4 remaining recents appear in order.
    expect(recentOpts.map((o) => o.kind === 'folder' && o.folder.id)).toEqual([
      'mfl_bills',
      'mfl_clients',
      'mfl_travel',
      'mfl_work',
    ]);
    // Archive and Trash remain in Other folders; Inbox, Sent, Drafts, Snoozed are excluded.
    expect(otherOpts.map((o) => o.kind === 'folder' && o.folder.id)).toEqual(['mfl_archive', 'mfl_trash']);
    expect(options[options.length - 1]).toEqual({ kind: 'new', key: 'new' });
  });

  it('filters all three sections by query while preserving section order and deduplication', () => {
    const options = buildMovePickerOptions({
      folders,
      accountID: 'mac_a',
      excludeFolderID: 'mfl_inbox',
      query: 'e',
      suggested: [{ folder_id: 'mfl_receipts', reason: 'sender' }],
      recentIDs: ['mfl_receipts', 'mfl_clients'],
    });

    const folderKeys = options.filter((o) => o.kind === 'folder').map((o) => o.key);
    expect(folderKeys).toEqual(['mfl_receipts', 'mfl_clients', 'mfl_archive', 'mfl_projects', 'mfl_travel']);
  });
});

describe('resolveMovePickerActiveIndex', () => {
  const beforeSuggestions = buildMovePickerOptions({
    folders,
    accountID: 'mac_a',
    excludeFolderID: 'mfl_inbox',
    query: '',
    suggested: [],
    recentIDs: ['mfl_bills'],
  });

  const afterSuggestions = buildMovePickerOptions({
    folders,
    accountID: 'mac_a',
    excludeFolderID: 'mfl_inbox',
    query: '',
    suggested: [{ folder_id: 'mfl_receipts', reason: 'same_subject' }],
    recentIDs: ['mfl_bills'],
  });

  it('auto-highlights index 0 (top suggestion) for V -> Enter when the user has not interacted yet', () => {
    expect(beforeSuggestions[resolveMovePickerActiveIndex(beforeSuggestions, false, null)]?.key).toBe('mfl_bills');
    expect(afterSuggestions[resolveMovePickerActiveIndex(afterSuggestions, false, null)]?.key).toBe('mfl_receipts');
  });

  it('preserves the user highlight when late-arriving suggestions insert rows above it after keyboard navigation', () => {
    // User pressed ArrowDown from mfl_bills (idx 0) to mfl_archive (idx 1) before suggestions arrived.
    const pinnedKey = beforeSuggestions[1]!.key;
    expect(pinnedKey).toBe('mfl_archive');

    const idxAfter = resolveMovePickerActiveIndex(afterSuggestions, true, pinnedKey);
    expect(afterSuggestions[idxAfter]?.key).toBe('mfl_archive');
    expect(idxAfter).toBe(2);
  });

  it('preserves the first filtered match when late-arriving suggestions reorder options after typing', () => {
    const queryBefore = buildMovePickerOptions({
      folders,
      accountID: 'mac_a',
      excludeFolderID: 'mfl_inbox',
      query: 'r',
      suggested: [],
      recentIDs: [],
    });
    // Before suggestions arrive, index 0 for "r" is Archive.
    const pinnedKey = queryBefore[0]!.key;
    expect(pinnedKey).toBe('mfl_archive');

    const queryAfter = buildMovePickerOptions({
      folders,
      accountID: 'mac_a',
      excludeFolderID: 'mfl_inbox',
      query: 'r',
      suggested: [{ folder_id: 'mfl_receipts', reason: 'sender' }],
      recentIDs: [],
    });
    expect(queryAfter[0]!.key).toBe('mfl_receipts');
    const idxAfter = resolveMovePickerActiveIndex(queryAfter, true, pinnedKey);
    expect(queryAfter[idxAfter]?.key).toBe('mfl_archive');
  });
});

describe('splitSuggestionRowIDs & recents cache', () => {
  it('splits mixed message/thread IDs and caps at 50 rows', () => {
    const ids = Array.from({ length: 65 }, (_, i) => (i % 2 === 0 ? `msg_${i}` : `thr_${i}`));
    const { messageIDs, threadIDs } = splitSuggestionRowIDs(ids);
    expect(messageIDs.length + threadIDs.length).toBe(50);
    expect(messageIDs).toHaveLength(25);
    expect(threadIDs).toHaveLength(25);
  });

  it('records cached recents in TanStack Query (capped at 4) and clears them on Undo', () => {
    const queryClient = new QueryClient();
    recordCachedRecentMoveFolder(queryClient, 'usr_1', 'mac_a', 'mfl_1');
    recordCachedRecentMoveFolder(queryClient, 'usr_1', 'mac_a', 'mfl_2');
    recordCachedRecentMoveFolder(queryClient, 'usr_1', 'mac_a', 'mfl_3');
    recordCachedRecentMoveFolder(queryClient, 'usr_1', 'mac_a', 'mfl_4');
    recordCachedRecentMoveFolder(queryClient, 'usr_1', 'mac_a', 'mfl_5');
    recordCachedRecentMoveFolder(queryClient, 'usr_1', 'mac_a', 'mfl_2');

    expect(queryClient.getQueryData(mailMoveRecentsKey('usr_1', 'mac_a'))).toEqual([
      'mfl_2',
      'mfl_5',
      'mfl_4',
      'mfl_3',
    ]);

    clearCachedMoveSuggestions(queryClient, 'usr_1');
    expect(queryClient.getQueryData(mailMoveRecentsKey('usr_1', 'mac_a'))).toBeUndefined();
  });
});
