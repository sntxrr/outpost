import { describe, expect, it } from 'vitest';
import type { MailAccount, MailFolder } from './api';
import {
  evaluateFolderDrop,
  evaluateMailViewDrop,
  evaluateUnifiedDrop,
  resolveDraggedMailRows,
  type DraggedMailRow,
  type MailDragContext,
} from './mail-drag';
import { availableActions } from './triage';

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

function makeRow(overrides: Partial<DraggedMailRow> = {}): DraggedMailRow {
  return {
    id: 'msg_1',
    messageID: 'msg_1',
    accountID: 'mac_a',
    isFlagged: false,
    ...overrides,
  };
}

const accounts = new Map<string, Pick<MailAccount, 'id' | 'name'>>([
  ['mac_a', { id: 'mac_a', name: 'Personal' }],
  ['mac_b', { id: 'mac_b', name: 'Work' }],
]);

const folders: MailFolder[] = [
  makeFolder({ id: 'mfl_a_inbox', account_id: 'mac_a', imap_name: 'INBOX', display_name: 'Inbox', role: 'inbox' }),
  makeFolder({ id: 'mfl_a_sent', account_id: 'mac_a', imap_name: 'Sent', display_name: 'Sent', role: 'sent' }),
  makeFolder({ id: 'mfl_a_drafts', account_id: 'mac_a', imap_name: 'Drafts', display_name: 'Drafts', role: 'drafts' }),
  makeFolder({ id: 'mfl_a_snoozed', account_id: 'mac_a', imap_name: 'Snoozed', display_name: 'Snoozed', role: 'snoozed' }),
  makeFolder({ id: 'mfl_a_spam', account_id: 'mac_a', imap_name: 'Junk', display_name: 'Spam', role: 'spam' }),
  makeFolder({ id: 'mfl_a_trash', account_id: 'mac_a', imap_name: 'Trash', display_name: 'Trash', role: 'trash' }),
  makeFolder({ id: 'mfl_a_projects', account_id: 'mac_a', imap_name: 'Projects', display_name: 'Projects' }),
  makeFolder({ id: 'mfl_a_container', account_id: 'mac_a', imap_name: 'WorkContainer', display_name: 'WorkContainer', selectable: false }),
  makeFolder({ id: 'mfl_b_inbox', account_id: 'mac_b', imap_name: 'INBOX', display_name: 'Inbox', role: 'inbox' }),
  makeFolder({ id: 'mfl_b_spam', account_id: 'mac_b', imap_name: 'Junk', display_name: 'Spam', role: 'spam' }),
  makeFolder({ id: 'mfl_b_trash', account_id: 'mac_b', imap_name: 'Trash', display_name: 'Trash', role: 'trash' }),
  makeFolder({ id: 'mfl_b_clients', account_id: 'mac_b', imap_name: 'Clients', display_name: 'Clients' }),
];

const byID = (id: string) => folders.find((f) => f.id === id)!;

describe('resolveDraggedMailRows', () => {
  it('carries the full selection when dragging a selected row, or only the row when unselected', () => {
    const a = makeRow({ id: 'msg_1' });
    const b = makeRow({ id: 'msg_2', accountID: 'mac_b' });
    const c = makeRow({ id: 'msg_3' });

    expect(resolveDraggedMailRows(a, true, [a, b])).toEqual([a, b]);
    expect(resolveDraggedMailRows(c, false, [a, b])).toEqual([c]);
    expect(resolveDraggedMailRows(c, true, [a, b])).toEqual([c]);
  });
});

describe('evaluateUnifiedDrop', () => {
  it('accepts single and mixed-account drops on Flagged and ignores other unified views', () => {
    const ctx: MailDragContext = {
      rows: [makeRow({ id: 'msg_1', accountID: 'mac_a' }), makeRow({ id: 'msg_2', accountID: 'mac_b' })],
      fromUnifiedView: 'all_inboxes',
      fromSearch: false,
      allowedActions: availableActions('inbox'),
    };
    expect(evaluateUnifiedDrop(ctx, 'flagged')).toEqual({ status: 'valid', action: 'flag' });
    expect(evaluateUnifiedDrop(ctx, 'all_inboxes')).toEqual({ status: 'noop' });
    expect(evaluateUnifiedDrop(ctx, 'all_mail')).toEqual({ status: 'noop' });
    expect(evaluateUnifiedDrop(ctx, 'snoozed')).toEqual({ status: 'noop' });
  });

  it('treats Flagged as a no-op when already viewing Flagged without search', () => {
    const ctx: MailDragContext = {
      rows: [makeRow({ isFlagged: true })],
      fromUnifiedView: 'flagged',
      fromSearch: false,
      allowedActions: availableActions(undefined),
    };
    expect(evaluateUnifiedDrop(ctx, 'flagged')).toEqual({ status: 'noop' });
    expect(evaluateUnifiedDrop({ ...ctx, fromSearch: true }, 'flagged')).toEqual({ status: 'valid', action: 'flag' });
  });
});

describe('evaluateFolderDrop', () => {
  it('routes Spam and Trash through triage actions for single or mixed accounts', () => {
    const mixed: MailDragContext = {
      rows: [makeRow({ id: 'msg_1', accountID: 'mac_a' }), makeRow({ id: 'msg_2', accountID: 'mac_b' })],
      fromUnifiedView: 'all_inboxes',
      fromSearch: false,
      allowedActions: availableActions('inbox'),
    };
    expect(evaluateFolderDrop(mixed, byID('mfl_a_spam'), folders, accounts)).toEqual({ status: 'valid', action: 'spam' });
    expect(evaluateFolderDrop(mixed, byID('mfl_b_spam'), folders, accounts)).toEqual({ status: 'valid', action: 'spam' });
    expect(evaluateFolderDrop(mixed, byID('mfl_a_trash'), folders, accounts)).toEqual({ status: 'valid', action: 'trash' });
    expect(evaluateFolderDrop(mixed, byID('mfl_b_trash'), folders, accounts)).toEqual({ status: 'valid', action: 'trash' });
  });

  it('refuses Spam when a dragged account has no Spam folder', () => {
    const withoutWorkSpam = folders.filter((f) => f.id !== 'mfl_b_spam');
    const mixed: MailDragContext = {
      rows: [makeRow({ id: 'msg_1', accountID: 'mac_a' }), makeRow({ id: 'msg_2', accountID: 'mac_b' })],
      fromUnifiedView: 'all_inboxes',
      fromSearch: false,
      allowedActions: availableActions('inbox'),
    };
    expect(evaluateFolderDrop(mixed, byID('mfl_a_spam'), withoutWorkSpam, accounts)).toEqual({
      status: 'invalid',
      reason: 'missing-role',
      message: 'Can’t move to Spam',
      detail: 'Work has no Spam folder.',
    });
  });

  it('keeps Spam/Trash as no-ops when already in that role or disallowed (Sent -> Spam)', () => {
    const inSpam: MailDragContext = {
      rows: [makeRow({ accountID: 'mac_a' })],
      fromFolderID: 'mfl_a_spam',
      fromSearch: false,
      allowedActions: availableActions('spam'),
    };
    expect(evaluateFolderDrop(inSpam, byID('mfl_a_spam'), folders, accounts)).toEqual({ status: 'noop' });
    expect(evaluateFolderDrop(inSpam, byID('mfl_b_spam'), folders, accounts)).toEqual({ status: 'noop' });
    expect(evaluateFolderDrop(inSpam, byID('mfl_a_trash'), folders, accounts)).toEqual({ status: 'valid', action: 'trash' });

    const inSent: MailDragContext = {
      rows: [makeRow({ accountID: 'mac_a' })],
      fromFolderID: 'mfl_a_sent',
      fromSearch: false,
      allowedActions: availableActions('sent'),
    };
    expect(evaluateFolderDrop(inSent, byID('mfl_a_spam'), folders, accounts)).toEqual({ status: 'noop' });
    expect(evaluateFolderDrop(inSent, byID('mfl_a_trash'), folders, accounts)).toEqual({ status: 'valid', action: 'trash' });
  });

  it('accepts same-account regular folders and refuses cross-account and mixed-account drops', () => {
    const personalOnly: MailDragContext = {
      rows: [makeRow({ id: 'msg_1', accountID: 'mac_a' })],
      fromFolderID: 'mfl_a_inbox',
      fromSearch: false,
      allowedActions: availableActions('inbox'),
    };
    expect(evaluateFolderDrop(personalOnly, byID('mfl_a_projects'), folders, accounts)).toEqual({
      status: 'valid',
      action: 'move',
      folder: byID('mfl_a_projects'),
    });
    expect(evaluateFolderDrop(personalOnly, byID('mfl_a_inbox'), folders, accounts)).toEqual({ status: 'noop' });
    expect(evaluateFolderDrop(personalOnly, byID('mfl_b_clients'), folders, accounts)).toEqual({
      status: 'invalid',
      reason: 'other-account',
      message: 'Can’t move to Clients',
      detail: 'Mail can’t move between accounts. Clients only takes mail from Work.',
    });

    const mixed: MailDragContext = {
      rows: [makeRow({ id: 'msg_1', accountID: 'mac_a' }), makeRow({ id: 'msg_2', accountID: 'mac_b' })],
      fromUnifiedView: 'all_inboxes',
      fromSearch: false,
      allowedActions: availableActions('inbox'),
    };
    expect(evaluateFolderDrop(mixed, byID('mfl_a_projects'), folders, accounts)).toEqual({
      status: 'invalid',
      reason: 'mixed-accounts',
      message: 'Can’t move to Projects',
      detail: 'These messages are from different accounts. Projects only takes mail from Personal.',
    });
  });

  it('treats Snoozed, Drafts, Sent, non-selectable folders, and All Inboxes -> own Inbox as no-ops', () => {
    const fromAllInboxes: MailDragContext = {
      rows: [makeRow({ id: 'msg_1', accountID: 'mac_a' })],
      fromUnifiedView: 'all_inboxes',
      fromSearch: false,
      allowedActions: availableActions('inbox'),
    };
    expect(evaluateFolderDrop(fromAllInboxes, byID('mfl_a_snoozed'), folders, accounts)).toEqual({ status: 'noop' });
    expect(evaluateFolderDrop(fromAllInboxes, byID('mfl_a_drafts'), folders, accounts)).toEqual({ status: 'noop' });
    expect(evaluateFolderDrop(fromAllInboxes, byID('mfl_a_sent'), folders, accounts)).toEqual({ status: 'noop' });
    expect(evaluateFolderDrop(fromAllInboxes, byID('mfl_a_container'), folders, accounts)).toEqual({ status: 'noop' });
    expect(evaluateFolderDrop(fromAllInboxes, byID('mfl_a_inbox'), folders, accounts)).toEqual({ status: 'noop' });
    expect(evaluateFolderDrop(fromAllInboxes, byID('mfl_b_inbox'), folders, accounts)).toMatchObject({
      status: 'invalid',
      reason: 'other-account',
    });
  });
});

describe('evaluateMailViewDrop', () => {
  const newslettersView = { id: 'newsletters', name: 'Newsletters', supports_overrides: true };
  const ruleView = { id: 'mrl_01234567-89ab-cdef-0123-456789abcdef', name: 'Invoices', supports_overrides: true };
  const vipView = { id: 'vip', name: 'VIP', supports_overrides: false };
  const vipFlaggedView = { id: 'vip', name: 'VIP', supports_overrides: true };

  it('accepts copy drag-and-drop onto non-VIP built-in and rule-backed views across accounts', () => {
    const ctx: MailDragContext = {
      rows: [
        makeRow({ id: 'msg_1', accountID: 'mac_a', folderRole: 'inbox' }),
        makeRow({ id: 'msg_2', accountID: 'mac_b', folderRole: 'inbox' }),
      ],
      fromUnifiedView: 'all_mail',
      fromSearch: false,
      allowedActions: availableActions(undefined),
    };
    expect(evaluateMailViewDrop(ctx, newslettersView)).toEqual({
      status: 'valid',
      action: 'view_add',
      view: { id: 'newsletters', name: 'Newsletters' },
    });
    expect(evaluateMailViewDrop(ctx, ruleView)).toEqual({
      status: 'valid',
      action: 'view_add',
      view: { id: ruleView.id, name: 'Invoices' },
    });
  });

  it('keeps VIP and non-override views strictly non-droppable', () => {
    const ctx: MailDragContext = {
      rows: [makeRow({ id: 'msg_1', folderRole: 'inbox' })],
      fromUnifiedView: 'all_inboxes',
      fromSearch: false,
      allowedActions: availableActions('inbox'),
    };
    expect(evaluateMailViewDrop(ctx, vipView)).toEqual({ status: 'noop' });
    expect(evaluateMailViewDrop(ctx, vipFlaggedView)).toEqual({ status: 'noop' });
  });

  it('treats dropping onto the currently open view as a no-op outside search', () => {
    const ctx: MailDragContext = {
      rows: [makeRow({ id: 'msg_1', folderRole: 'inbox' })],
      fromMailViewID: 'newsletters',
      fromSearch: false,
      allowedActions: availableActions(undefined),
    };
    expect(evaluateMailViewDrop(ctx, newslettersView)).toEqual({ status: 'noop' });
    expect(evaluateMailViewDrop({ ...ctx, fromSearch: true }, newslettersView)).toEqual({
      status: 'valid',
      action: 'view_add',
      view: { id: 'newsletters', name: 'Newsletters' },
    });
  });

  it('refuses rows from any folder but Inbox with a clear invalid verdict', () => {
    for (const role of ['trash', 'spam', 'drafts', 'sent', 'archive', 'snoozed', ''] as const) {
      const ctx: MailDragContext = {
        rows: [makeRow({ id: 'msg_1', folderRole: role })],
        fromFolderID: `mfl_a_${role}`,
        fromFolderRole: role,
        fromSearch: false,
        allowedActions: availableActions(role),
      };
      expect(evaluateMailViewDrop(ctx, newslettersView)).toEqual({
        status: 'invalid',
        reason: 'ineligible-view',
        message: 'Can’t add to Newsletters',
        detail: 'Only Inbox mail can be added to Mail Views.',
      });
    }
  });

  it('refuses conversation rows dragged from the unified Snoozed view, which carry no folder role', () => {
    const ctx: MailDragContext = {
      rows: [makeRow({ id: 'thr_1', folderRole: undefined })],
      fromUnifiedView: 'snoozed',
      fromSearch: false,
      allowedActions: availableActions('snoozed'),
    };
    expect(evaluateMailViewDrop(ctx, newslettersView)).toMatchObject({ status: 'invalid', reason: 'ineligible-view' });
  });
});
