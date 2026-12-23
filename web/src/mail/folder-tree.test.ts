import { describe, expect, it, vi } from 'vitest';
import { resolveContextMenuEntries } from '../components/ui/context-menu-rules';
import type { MailFolder } from './api';
import { ancestorIDs, buildFolderTree, mailFolderMenuActions, type MailFolderMenuTarget } from './folder-tree';

function makeFolder(overrides: Partial<MailFolder> = {}): MailFolder {
  return {
    id: 'fld_custom',
    account_id: 'acc_1',
    imap_name: 'Projects',
    display_name: 'Projects',
    delimiter: '/',
    selectable: true,
    unread_count: 0,
    total_count: 0,
    ...overrides,
  };
}

function makeTarget(overrides: Partial<MailFolderMenuTarget> = {}): MailFolderMenuTarget {
  return {
    folder: makeFolder(),
    protected: false,
    canEmpty: false,
    checkedCount: 0,
    takesChecked: false,
    onMoveChecked: vi.fn(),
    onNewFolderInside: vi.fn(),
    onRename: vi.fn(),
    onDelete: vi.fn(),
    onEmpty: vi.fn(),
    ...overrides,
  };
}

describe('mailFolderMenuActions', () => {
  it('offers New folder inside, Rename, and a separated danger Delete permanently for custom folders', () => {
    const entries = resolveContextMenuEntries(mailFolderMenuActions, {
      target: makeTarget(),
      count: 1,
    });
    expect(entries.map((entry) => (entry.kind === 'separator' ? '---' : entry.label))).toEqual([
      'New folder inside',
      'Rename',
      '---',
      'Delete permanently',
    ]);
    const deleteEntry = entries.find((entry) => entry.kind === 'item' && entry.id === 'delete');
    expect(deleteEntry?.kind === 'item' && deleteEntry.tone).toBe('danger');
  });

  it('omits Rename, Delete, and trailing separators for protected folders', () => {
    const entries = resolveContextMenuEntries(mailFolderMenuActions, {
      target: makeTarget({
        folder: makeFolder({ id: 'fld_inbox', imap_name: 'INBOX', display_name: 'Inbox', role: 'inbox' }),
        protected: true,
      }),
      count: 1,
    });
    expect(entries.map((entry) => (entry.kind === 'separator' ? '---' : entry.label))).toEqual([
      'New folder inside',
    ]);
  });

  it('prepends Move N selected here when checked messages can move to the folder', () => {
    const onMoveChecked = vi.fn();
    const target = makeTarget({ checkedCount: 3, takesChecked: true, onMoveChecked });
    const entries = resolveContextMenuEntries(mailFolderMenuActions, { target, count: 1 });
    expect(entries.map((entry) => (entry.kind === 'separator' ? '---' : entry.label))).toEqual([
      'Move 3 selected here',
      'New folder inside',
      'Rename',
      '---',
      'Delete permanently',
    ]);
    const moveEntry = entries[0];
    expect(moveEntry?.kind).toBe('item');
    if (moveEntry?.kind === 'item') moveEntry.onSelect({ target, count: 1 });
    expect(onMoveChecked).toHaveBeenCalledTimes(1);
  });

  it('offers Empty Trash (disabled when empty, danger when populated) and Empty Spam only on those roles', () => {
    const emptyTrash = resolveContextMenuEntries(mailFolderMenuActions, {
      target: makeTarget({
        folder: makeFolder({ id: 'fld_trash', imap_name: 'Trash', display_name: 'Trash', role: 'trash', total_count: 0 }),
        protected: true,
        canEmpty: true,
      }),
      count: 1,
    });
    expect(emptyTrash.map((entry) => (entry.kind === 'separator' ? '---' : entry.label))).toEqual([
      'New folder inside',
      '---',
      'Empty Trash',
    ]);
    const emptyTrashItem = emptyTrash.find((entry) => entry.kind === 'item' && entry.id === 'empty');
    expect(emptyTrashItem?.kind === 'item' && emptyTrashItem.disabled).toBe(true);
    expect(emptyTrashItem?.kind === 'item' && emptyTrashItem.tone).toBe('danger');

    const onEmpty = vi.fn();
    const spamTarget = makeTarget({
      folder: makeFolder({ id: 'fld_spam', imap_name: 'Junk', display_name: 'Spam', role: 'spam', total_count: 4 }),
      protected: true,
      canEmpty: true,
      onEmpty,
    });
    const fullSpam = resolveContextMenuEntries(mailFolderMenuActions, { target: spamTarget, count: 1 });
    expect(fullSpam.map((entry) => (entry.kind === 'separator' ? '---' : entry.label))).toEqual([
      'New folder inside',
      '---',
      'Empty Spam',
    ]);
    const emptySpamItem = fullSpam.find((entry) => entry.kind === 'item' && entry.id === 'empty');
    expect(emptySpamItem?.kind === 'item' && emptySpamItem.disabled).toBe(false);
    if (emptySpamItem?.kind === 'item') emptySpamItem.onSelect({ target: spamTarget, count: 1 });
    expect(onEmpty).toHaveBeenCalledTimes(1);
  });

  it('offers Empty Drafts on the drafts role using emptyCount (reflecting local + remote drafts)', () => {
    const emptyDrafts = resolveContextMenuEntries(mailFolderMenuActions, {
      target: makeTarget({
        folder: makeFolder({ id: 'fld_drafts', imap_name: 'Drafts', display_name: 'Drafts', role: 'drafts', total_count: 0 }),
        protected: true,
        canEmpty: true,
        emptyCount: 0,
      }),
      count: 1,
    });
    expect(emptyDrafts.map((entry) => (entry.kind === 'separator' ? '---' : entry.label))).toEqual([
      'New folder inside',
      '---',
      'Empty Drafts',
    ]);
    const disabledItem = emptyDrafts.find((entry) => entry.kind === 'item' && entry.id === 'empty');
    expect(disabledItem?.kind === 'item' && disabledItem.disabled).toBe(true);
    expect(disabledItem?.kind === 'item' && disabledItem.tone).toBe('danger');

    const onEmpty = vi.fn();
    const populatedTarget = makeTarget({
      folder: makeFolder({ id: 'fld_drafts', imap_name: 'Drafts', display_name: 'Drafts', role: 'drafts', total_count: 0 }),
      protected: true,
      canEmpty: true,
      emptyCount: 2,
      onEmpty,
    });
    const populatedDrafts = resolveContextMenuEntries(mailFolderMenuActions, { target: populatedTarget, count: 1 });
    const enabledItem = populatedDrafts.find((entry) => entry.kind === 'item' && entry.id === 'empty');
    expect(enabledItem?.kind === 'item' && enabledItem.disabled).toBe(false);
    if (enabledItem?.kind === 'item') enabledItem.onSelect({ target: populatedTarget, count: 1 });
    expect(onEmpty).toHaveBeenCalledTimes(1);
  });
});

describe('ancestorIDs and buildFolderTree', () => {
  const inboxNamespaceFolders: MailFolder[] = [
    makeFolder({ id: 'fld_inbox', imap_name: 'INBOX', display_name: 'Inbox', delimiter: '.', role: 'inbox' }),
    makeFolder({ id: 'fld_snoozed', imap_name: 'INBOX.Snoozed', display_name: 'Snoozed', delimiter: '.', role: 'snoozed', parent_id: 'fld_inbox' }),
    makeFolder({ id: 'fld_drafts', imap_name: 'INBOX.Drafts', display_name: 'Drafts', delimiter: '.', role: 'drafts', parent_id: 'fld_inbox' }),
    makeFolder({ id: 'fld_sent', imap_name: 'INBOX.Sent', display_name: 'Sent', delimiter: '.', role: 'sent', parent_id: 'fld_inbox' }),
    makeFolder({ id: 'fld_archive', imap_name: 'INBOX.Archive', display_name: 'Archive', delimiter: '.', role: 'archive', parent_id: 'fld_inbox' }),
    makeFolder({ id: 'fld_spam', imap_name: 'INBOX.Spam', display_name: 'Spam', delimiter: '.', role: 'spam', parent_id: 'fld_inbox' }),
    makeFolder({ id: 'fld_trash', imap_name: 'INBOX.Trash', display_name: 'Trash', delimiter: '.', role: 'trash', parent_id: 'fld_inbox' }),
    makeFolder({ id: 'fld_archive_2025', imap_name: 'INBOX.Archive.2025', display_name: '2025', delimiter: '.', parent_id: 'fld_archive' }),
    makeFolder({ id: 'fld_archive_receipts', imap_name: 'INBOX.Archive.2025.Receipts', display_name: 'Receipts', delimiter: '.', parent_id: 'fld_archive_2025' }),
    makeFolder({ id: 'fld_vip', imap_name: 'INBOX.VIP', display_name: 'VIP', delimiter: '.', parent_id: 'fld_inbox' }),
    makeFolder({ id: 'fld_vip_urgent', imap_name: 'INBOX.VIP.Urgent', display_name: 'Urgent', delimiter: '.', parent_id: 'fld_vip' }),
  ];

  it('never expands Inbox when selecting lifted role folders on INBOX.-namespace servers', () => {
    const tree = buildFolderTree(inboxNamespaceFolders);
    const inboxNode = tree.find((node) => node.folder.id === 'fld_inbox');
    expect(inboxNode?.children.map((child) => child.folder.id)).toEqual(['fld_vip']);

    for (const roleFolderID of ['fld_snoozed', 'fld_drafts', 'fld_sent', 'fld_archive', 'fld_spam', 'fld_trash']) {
      expect([...ancestorIDs(inboxNamespaceFolders, roleFolderID)]).toEqual([]);
    }
  });

  it('stops ancestor expansion at a lifted role folder for custom subfolders nested beneath it', () => {
    expect([...ancestorIDs(inboxNamespaceFolders, 'fld_archive_2025')]).toEqual(['fld_archive']);
    expect([...ancestorIDs(inboxNamespaceFolders, 'fld_archive_receipts')]).toEqual(['fld_archive_2025', 'fld_archive']);
    expect(ancestorIDs(inboxNamespaceFolders, 'fld_archive_receipts').has('fld_inbox')).toBe(false);
  });

  it('still expands Inbox and intermediate custom parents for custom folders nested directly under Inbox', () => {
    expect([...ancestorIDs(inboxNamespaceFolders, 'fld_vip')]).toEqual(['fld_inbox']);
    expect([...ancestorIDs(inboxNamespaceFolders, 'fld_vip_urgent')]).toEqual(['fld_vip', 'fld_inbox']);
  });

  it('returns an empty set for root folders, unknown IDs, and terminates safely on cyclic parents', () => {
    expect([...ancestorIDs(inboxNamespaceFolders, 'fld_inbox')]).toEqual([]);
    expect([...ancestorIDs(inboxNamespaceFolders, undefined)]).toEqual([]);
    expect([...ancestorIDs(inboxNamespaceFolders, 'fld_missing')]).toEqual([]);

    const cyclic: MailFolder[] = [
      makeFolder({ id: 'fld_a', imap_name: 'A', display_name: 'A', parent_id: 'fld_b' }),
      makeFolder({ id: 'fld_b', imap_name: 'B', display_name: 'B', parent_id: 'fld_a' }),
    ];
    expect([...ancestorIDs(cyclic, 'fld_a')]).toEqual(['fld_b', 'fld_a']);
  });
});
