import { describe, expect, it, vi } from 'vitest';
import { resolveContextMenuEntries } from '../components/ui/context-menu-rules';
import { buildMailRuleDraftFromMessage } from './rule-prefill';
import { availableActions, mailMessageContextActions, type MailContextMenuActions } from './triage';
import {
  formatMailMoveFailureToast,
  formatMailMoveToast,
  formatOptimisticMailMoveToast,
  movedNotice,
} from './undo';

function makeTarget(overrides: Partial<MailContextMenuActions> = {}): MailContextMenuActions {
  return {
    canSend: true,
    canReply: true,
    canAddToTasks: true,
    canAddToCalendar: true,
    canCreateRule: true,
    canPrint: true,
    allPinned: false,
    allFlagged: false,
    anyUnread: true,
    allowed: availableActions('inbox'),
    canSnooze: true,
    canEditViews: true,
    pending: false,
    onReply: vi.fn(),
    onReplyAll: vi.fn(),
    onForward: vi.fn(),
    onArchive: vi.fn(),
    onMoveToInbox: vi.fn(),
    onPin: vi.fn(),
    onFlag: vi.fn(),
    onToggleRead: vi.fn(),
    onSnooze: vi.fn(),
    onMove: vi.fn(),
    onEditViews: vi.fn(),
    onAddToTasksNew: vi.fn(),
    onAddToTasksExisting: vi.fn(),
    onAddToCalendar: vi.fn(),
    onCreateRule: vi.fn(),
    onPrint: vi.fn(),
    onSpam: vi.fn(),
    onTrash: vi.fn(),
    onDelete: vi.fn(),
    ...overrides,
  };
}

describe('availableActions', () => {
  it('offers move_to_inbox for Trash, Archive, custom folders, and mixed views, and excludes Inbox, Spam, Sent, Drafts, and Snoozed', () => {
    expect(availableActions('trash').has('move_to_inbox')).toBe(true);
    expect(availableActions('archive').has('move_to_inbox')).toBe(true);
    expect(availableActions('').has('move_to_inbox')).toBe(true);
    expect(availableActions(undefined).has('move_to_inbox')).toBe(true);

    expect(availableActions('inbox').has('move_to_inbox')).toBe(false);
    expect(availableActions('spam').has('move_to_inbox')).toBe(false);
    expect(availableActions('spam').has('not_spam')).toBe(true);
    expect(availableActions('sent').has('move_to_inbox')).toBe(false);
    expect(availableActions('drafts').has('move_to_inbox')).toBe(false);
    expect(availableActions('snoozed').has('move_to_inbox')).toBe(false);
  });
});

describe('mailMessageContextActions', () => {
  it('shows single-message reply, cross-pillar, utility, and inbox triage actions without View source or Move to Inbox', () => {
    const entries = resolveContextMenuEntries(mailMessageContextActions, {
      target: makeTarget(),
      count: 1,
    });
    const labels = entries.filter((e) => e.kind === 'item').map((e) => e.label);
    expect(labels).toEqual([
      'Reply',
      'Reply all',
      'Forward',
      'Archive',
      'Pin',
      'Star',
      'Mark read',
      'Snooze',
      'Move',
      'Mail views…',
      'Add to Tasks: New task',
      'Add to a task…',
      'Add to calendar',
      'Create rule…',
      'Print',
      'Spam',
      'Move to Trash',
    ]);
    expect(labels).not.toContain('View source');
    expect(labels).not.toContain('Move to Inbox');
  });

  it('hides single-only actions for a multi-selection and collapses leading separators', () => {
    const entries = resolveContextMenuEntries(mailMessageContextActions, {
      target: makeTarget({ allPinned: true, allFlagged: true, anyUnread: false }),
      count: 3,
    });
    expect(entries[0]?.kind).toBe('item');
    const labels = entries.filter((e) => e.kind === 'item').map((e) => e.label);
    expect(labels).toEqual(['Archive', 'Unpin', 'Unstar', 'Mark unread', 'Snooze', 'Move', 'Mail views…', 'Spam', 'Move to Trash']);
  });

  it('offers Remove from <View> in right-click menu when viewing an override-capable Mail View', () => {
    const onRemove = vi.fn();
    const entries = resolveContextMenuEntries(mailMessageContextActions, {
      target: makeTarget({
        currentMailViewName: 'Newsletters',
        onRemoveFromCurrentView: onRemove,
      }),
      count: 2,
    });
    const labels = entries.filter((e) => e.kind === 'item').map((e) => e.label);
    expect(labels).toContain('Mail views…');
    expect(labels).toContain('Remove from Newsletters');
  });

  it('offers Mark as VIP and Remove from VIP in right-click menu for single and batch selections', () => {
    const onToggleVIP = vi.fn();
    const markEntries = resolveContextMenuEntries(mailMessageContextActions, {
      target: makeTarget({ canToggleVIP: true, allVIP: false, onToggleVIP }),
      count: 1,
    });
    const markItem = markEntries.find((e) => e.kind === 'item' && e.id === 'vip');
    expect(markItem?.kind === 'item' && markItem.label).toBe('Mark as VIP');

    const removeEntries = resolveContextMenuEntries(mailMessageContextActions, {
      target: makeTarget({ canToggleVIP: true, allVIP: true, onToggleVIP }),
      count: 3,
    });
    const removeItem = removeEntries.find((e) => e.kind === 'item' && e.id === 'vip');
    expect(removeItem?.kind === 'item' && removeItem.label).toBe('Remove from VIP');
  });

  it('exposes Move to Inbox in Trash, Archive, and custom folders, and respects Spam, Sent, Drafts, Snoozed, and no-SMTP guards', () => {
    const trashEntries = resolveContextMenuEntries(mailMessageContextActions, {
      target: makeTarget({ allowed: availableActions('trash'), canSnooze: false, canEditViews: false }),
      count: 1,
    });
    const trashLabels = trashEntries.filter((e) => e.kind === 'item').map((e) => e.label);
    expect(trashLabels).toEqual([
      'Reply',
      'Reply all',
      'Forward',
      'Archive',
      'Move to Inbox',
      'Pin',
      'Star',
      'Mark read',
      'Move',
      'Add to Tasks: New task',
      'Add to a task…',
      'Add to calendar',
      'Create rule…',
      'Print',
      'Spam',
      'Delete permanently',
    ]);

    const archiveEntries = resolveContextMenuEntries(mailMessageContextActions, {
      target: makeTarget({ allowed: availableActions('archive') }),
      count: 2,
    });
    const archiveLabels = archiveEntries.filter((e) => e.kind === 'item').map((e) => e.label);
    expect(archiveLabels).toEqual(['Move to Inbox', 'Pin', 'Star', 'Mark read', 'Snooze', 'Move', 'Mail views…', 'Spam', 'Move to Trash']);

    const customEntries = resolveContextMenuEntries(mailMessageContextActions, {
      target: makeTarget({ allowed: availableActions('') }),
      count: 2,
    });
    const customLabels = customEntries.filter((e) => e.kind === 'item').map((e) => e.label);
    expect(customLabels).toEqual(['Archive', 'Move to Inbox', 'Pin', 'Star', 'Mark read', 'Snooze', 'Move', 'Mail views…', 'Spam', 'Move to Trash']);

    const spamEntries = resolveContextMenuEntries(mailMessageContextActions, {
      target: makeTarget({ allowed: availableActions('spam'), canSnooze: false, canEditViews: false }),
      count: 2,
    });
    const spamLabels = spamEntries.filter((e) => e.kind === 'item').map((e) => e.label);
    expect(spamLabels).toEqual(['Pin', 'Star', 'Mark read', 'Move', 'Not spam', 'Move to Trash', 'Delete permanently']);

    const draftEntries = resolveContextMenuEntries(mailMessageContextActions, {
      target: makeTarget({
        allowed: availableActions('drafts'),
        canReply: false,
        canAddToTasks: false,
        canAddToCalendar: false,
        canCreateRule: false,
        canSnooze: false,
        canEditViews: false,
      }),
      count: 1,
    });
    const draftLabels = draftEntries.filter((e) => e.kind === 'item').map((e) => e.label);
    expect(draftLabels).toEqual(['Pin', 'Star', 'Mark read', 'Move', 'Print', 'Move to Trash']);

    const snoozedEntries = resolveContextMenuEntries(mailMessageContextActions, {
      target: makeTarget({ allowed: availableActions('snoozed') }),
      count: 2,
    });
    const snoozedLabels = snoozedEntries.filter((e) => e.kind === 'item').map((e) => e.label);
    expect(snoozedLabels).not.toContain('Move to Inbox');

    const noSmtp = resolveContextMenuEntries(mailMessageContextActions, {
      target: makeTarget({ canSend: false }),
      count: 1,
    });
    const reply = noSmtp.find((e) => e.kind === 'item' && e.id === 'reply');
    expect(reply?.kind === 'item' && reply.disabled).toBe(true);
  });

  it('formats the Move to Inbox Undo toast notice', () => {
    expect(movedNotice('move_to_inbox', 1, 'message')).toBe('Moved 1 message to Inbox');
    expect(movedNotice('move_to_inbox', 3, 'conversation')).toBe('Moved 3 conversations to Inbox');
  });
});

describe('formatMailMoveToast', () => {
  it('names a single moved message on Trash using straight double quotes and structured title parts', () => {
    expect(
      formatMailMoveToast(
        'trash',
        [{ id: 'msg_1', messageID: 'msg_1', subject: '  Alder report  ' }],
        [{ message_id: 'msg_1' }],
      ),
    ).toEqual({
      message: 'Moved "Alder report" to Trash',
      titleParts: { prefix: 'Moved "', truncate: 'Alder report', suffix: '" to Trash' },
    });
  });

  it('matches moved[0] back to its row in mixed selections instead of blindly reading rows[0]', () => {
    expect(
      formatMailMoveToast(
        'trash',
        [
          { id: 'msg_already_trashed', messageID: 'msg_already_trashed', subject: 'Already in Trash' },
          { id: 'msg_moved', messageID: 'msg_moved', subject: 'Actually moved email' },
        ],
        [{ message_id: 'msg_moved' }],
      ),
    ).toEqual({
      message: 'Moved "Actually moved email" to Trash',
      titleParts: { prefix: 'Moved "', truncate: 'Actually moved email', suffix: '" to Trash' },
    });

    // When moved[0] does not match any selected message row, fall back rather than picking rows[0].
    expect(
      formatMailMoveToast(
        'trash',
        [
          { id: 'msg_1', messageID: 'msg_1', subject: 'Wrong row' },
          { id: 'msg_2', messageID: 'msg_2', subject: 'Other row' },
        ],
        [{ message_id: 'msg_unmatched' }],
      ),
    ).toEqual({
      message: 'Moved 1 message to Trash',
    });
  });

  it('names a single moved conversation on Trash even when moved[0] is an earlier message in the thread', () => {
    expect(
      formatMailMoveToast(
        'trash',
        [{ id: 'thr_1', messageID: 'msg_latest', subject: 'Quarterly budget review' }],
        [{ message_id: 'msg_latest' }, { message_id: 'msg_earlier' }],
      ),
    ).toEqual({
      message: 'Moved "Quarterly budget review" to Trash',
      titleParts: { prefix: 'Moved "', truncate: 'Quarterly budget review', suffix: '" to Trash' },
    });

    expect(
      formatMailMoveToast(
        'trash',
        [{ id: 'thr_1', messageID: 'msg_latest', subject: 'Quarterly budget review' }],
        [{ message_id: 'msg_earlier' }],
      ),
    ).toEqual({
      message: 'Moved "Quarterly budget review" to Trash',
      titleParts: { prefix: 'Moved "', truncate: 'Quarterly budget review', suffix: '" to Trash' },
    });
  });

  it('falls back to generic copy when a single trashed message or conversation is subjectless or whitespace-only', () => {
    expect(
      formatMailMoveToast(
        'trash',
        [{ id: 'msg_1', messageID: 'msg_1', subject: '' }],
        [{ message_id: 'msg_1' }],
      ),
    ).toEqual({ message: 'Moved 1 message to Trash' });

    expect(
      formatMailMoveToast(
        'trash',
        [{ id: 'msg_1', messageID: 'msg_1', subject: '   \t\n  ' }],
        [{ message_id: 'msg_1' }],
      ),
    ).toEqual({ message: 'Moved 1 message to Trash' });

    expect(
      formatMailMoveToast(
        'trash',
        [{ id: 'thr_1', messageID: 'msg_1', subject: '   ' }],
        [{ message_id: 'msg_1' }],
      ),
    ).toEqual({ message: 'Moved 1 conversation to Trash' });
  });

  it('uses Moved <N> messages/conversations to Trash for bulk Trash moves without structured truncation', () => {
    expect(
      formatMailMoveToast(
        'trash',
        [
          { id: 'msg_1', messageID: 'msg_1', subject: 'First' },
          { id: 'msg_2', messageID: 'msg_2', subject: 'Second' },
        ],
        [{ message_id: 'msg_1' }, { message_id: 'msg_2' }],
      ),
    ).toEqual({ message: 'Moved 2 messages to Trash' });

    expect(
      formatMailMoveToast(
        'trash',
        [
          { id: 'thr_1', messageID: 'msg_1', subject: 'Thread A' },
          { id: 'thr_2', messageID: 'msg_2', subject: 'Thread B' },
          { id: 'thr_3', messageID: 'msg_3', subject: 'Thread C' },
        ],
        [{ message_id: 'msg_1' }, { message_id: 'msg_2' }, { message_id: 'msg_3' }, { message_id: 'msg_4' }],
      ),
    ).toEqual({ message: 'Moved 3 conversations to Trash' });
  });

  it('leaves non-Trash move notices unchanged without structured title parts', () => {
    expect(
      formatMailMoveToast(
        'archive',
        [{ id: 'msg_1', messageID: 'msg_1', subject: 'Alder report' }],
        [{ message_id: 'msg_1' }],
      ),
    ).toEqual({ message: 'Archived 1 message' });

    expect(
      formatMailMoveToast(
        'move',
        [{ id: 'msg_1', messageID: 'msg_1', subject: 'Alder report' }],
        [{ message_id: 'msg_1' }],
        'Projects',
      ),
    ).toEqual({ message: 'Moved 1 message to Projects' });
  });
});

describe('formatOptimisticMailMoveToast', () => {
  it('names a single trashed row immediately with structured truncation parts and falls back for subjectless/bulk', () => {
    expect(
      formatOptimisticMailMoveToast('trash', [{ id: 'msg_1', messageID: 'msg_1', subject: '  Alder report  ' }]),
    ).toEqual({
      message: 'Moved "Alder report" to Trash',
      titleParts: { prefix: 'Moved "', truncate: 'Alder report', suffix: '" to Trash' },
    });

    expect(
      formatOptimisticMailMoveToast('trash', [{ id: 'msg_1', messageID: 'msg_1', subject: '   ' }]),
    ).toEqual({ message: 'Moved 1 message to Trash' });

    expect(
      formatOptimisticMailMoveToast('trash', [
        { id: 'thr_1', messageID: 'msg_1', subject: 'Thread A' },
        { id: 'thr_2', messageID: 'msg_2', subject: 'Thread B' },
      ]),
    ).toEqual({ message: 'Moved 2 conversations to Trash' });

    expect(
      formatOptimisticMailMoveToast('archive', [{ id: 'msg_1', messageID: 'msg_1', subject: 'Alder report' }]),
    ).toEqual({ message: 'Archived 1 message' });

    expect(
      formatOptimisticMailMoveToast('move', [{ id: 'msg_1', messageID: 'msg_1', subject: 'Alder report' }], 'Projects'),
    ).toEqual({ message: 'Moved 1 message to Projects' });
  });
});

describe('formatMailMoveFailureToast', () => {
  it('names a single Trash failure with structured truncation parts and formats other failure actions cleanly', () => {
    expect(
      formatMailMoveFailureToast('trash', [{ id: 'msg_1', messageID: 'msg_1', subject: 'Quarterly budget' }]),
    ).toEqual({
      message: 'Couldn’t move "Quarterly budget" to Trash',
      titleParts: { prefix: 'Couldn’t move "', truncate: 'Quarterly budget', suffix: '" to Trash' },
    });

    expect(
      formatMailMoveFailureToast('trash', [{ id: 'msg_1', messageID: 'msg_1', subject: '' }]),
    ).toEqual({ message: 'Couldn’t move 1 message to Trash' });

    expect(
      formatMailMoveFailureToast('trash', [
        { id: 'msg_1', messageID: 'msg_1', subject: 'A' },
        { id: 'msg_2', messageID: 'msg_2', subject: 'B' },
      ]),
    ).toEqual({ message: 'Couldn’t move 2 messages to Trash' });

    expect(
      formatMailMoveFailureToast('archive', [{ id: 'thr_1', messageID: 'msg_1', subject: 'Thread' }]),
    ).toEqual({ message: 'Couldn’t archive 1 conversation' });

    expect(
      formatMailMoveFailureToast('spam', [{ id: 'msg_1', messageID: 'msg_1', subject: 'Promo' }]),
    ).toEqual({ message: 'Couldn’t move 1 message to Spam' });

    expect(
      formatMailMoveFailureToast('move', [{ id: 'msg_1', messageID: 'msg_1', subject: 'Note' }], 'Projects'),
    ).toEqual({ message: 'Couldn’t move 1 message to Projects' });

    expect(
      formatMailMoveFailureToast('move_to_inbox', [{ id: 'msg_1', messageID: 'msg_1', subject: 'Note' }]),
    ).toEqual({ message: 'Couldn’t move 1 message to Inbox' });
  });
});

describe('buildMailRuleDraftFromMessage', () => {
  it('pre-fills a mailing_list contains condition and label name when list_id is present', () => {
    expect(
      buildMailRuleDraftFromMessage({
        accountID: 'mac_123',
        from: { name: 'News Bot', address: 'news@lists.example.test' },
        listID: 'Engineering Updates <eng-updates.lists.example.test>',
      }),
    ).toEqual({
      name: 'Engineering Updates',
      mail_account_id: 'mac_123',
      match_mode: 'all',
      conditions: [
        {
          field: 'mailing_list',
          operator: 'contains',
          value: 'eng-updates.lists.example.test',
        },
      ],
    });
  });

  it('pre-fills a from contains condition with sender address when list_id is absent', () => {
    expect(
      buildMailRuleDraftFromMessage({
        accountID: 'mac_123',
        from: { name: 'Acme Billing', address: 'billing@acme.test' },
      }),
    ).toEqual({
      name: 'Acme Billing',
      mail_account_id: 'mac_123',
      match_mode: 'all',
      conditions: [
        {
          field: 'from',
          operator: 'contains',
          value: 'billing@acme.test',
        },
      ],
    });
  });
});
