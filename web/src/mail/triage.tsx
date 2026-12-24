import { X } from 'lucide-react';
import type { ComponentProps, ReactNode } from 'react';
import { SelectionCount } from '../components/selection';
import { defineContextMenuActions } from '../components/ui/context-menu';
import { IconButton } from '../components/ui/icon-button';
import { PillarBar } from '../shell/pillar-frame';
import { MailThreadBar } from './thread-bar';
import type { MailMessageAction } from './triage-api';
import './triage.css';

/** The actions a folder offers, by the role of the folder the User is looking at. */
export function availableActions(folderRole: string | undefined): ReadonlySet<MailMessageAction> {
  const marks: MailMessageAction[] = ['mark_read', 'mark_unread', 'flag', 'unflag', 'pin', 'unpin'];
  switch (folderRole) {
    case 'inbox':
    case 'snoozed':
      return new Set<MailMessageAction>([...marks, 'archive', 'trash', 'spam']);
    case 'trash':
      return new Set<MailMessageAction>([...marks, 'archive', 'move_to_inbox', 'spam', 'delete']);
    case 'spam':
      return new Set<MailMessageAction>([...marks, 'not_spam', 'trash', 'delete']);
    case 'archive':
      return new Set<MailMessageAction>([...marks, 'move_to_inbox', 'trash', 'spam']);
    case 'sent':
    case 'drafts':
      return new Set<MailMessageAction>([...marks, 'trash']);
    default:
      // Custom folders ("") and mixed unified views (All Mail, Starred, Search).
      return new Set<MailMessageAction>([...marks, 'archive', 'move_to_inbox', 'trash', 'spam']);
  }
}

export interface MailContextMenuActions {
  canSend: boolean;
  canReply: boolean;
  canAddToTasks: boolean;
  canAddToCalendar: boolean;
  canCreateRule: boolean;
  canPrint: boolean;
  allPinned: boolean;
  allFlagged: boolean;
  anyUnread: boolean;
  allowed: ReadonlySet<MailMessageAction>;
  canSnooze: boolean;
  canEditViews: boolean;
  canToggleVIP?: boolean;
  allVIP?: boolean;
  currentMailViewName?: string;
  pending: boolean;
  onReply: () => void;
  onReplyAll: () => void;
  onForward: () => void;
  onArchive: () => void;
  onMoveToInbox: () => void;
  onPin: () => void;
  onFlag: () => void;
  onToggleRead: () => void;
  onSnooze: () => void;
  onMove: () => void;
  onEditViews: () => void;
  onToggleVIP?: () => void;
  onRemoveFromCurrentView?: () => void;
  onAddToTasksNew: () => void;
  onAddToTasksExisting: () => void;
  onAddToCalendar: () => void;
  onCreateRule: () => void;
  onPrint: () => void;
  onSpam: () => void;
  onTrash: () => void;
  onDelete: () => void;
}

/**
 * Shared declarative action table for Mail message right-click menus.
 * Single-message actions (Reply, Reply all, Forward, Add to Tasks, Add to
 * calendar, Print) appear only when one message is targeted;
 * triage actions work on one message or a batch and call the same handlers as
 * the toolbar and bulk bar.
 */
export const mailMessageContextActions = defineContextMenuActions<MailContextMenuActions>([
  {
    id: 'reply',
    label: 'Reply',
    scope: 'single',
    visible: ({ target }) => target.canReply,
    disabled: ({ target }) => !target.canSend,
    onSelect: ({ target }) => target.onReply(),
  },
  {
    id: 'reply-all',
    label: 'Reply all',
    scope: 'single',
    visible: ({ target }) => target.canReply,
    disabled: ({ target }) => !target.canSend,
    onSelect: ({ target }) => target.onReplyAll(),
  },
  {
    id: 'forward',
    label: 'Forward',
    scope: 'single',
    visible: ({ target }) => target.canReply,
    disabled: ({ target }) => !target.canSend,
    onSelect: ({ target }) => target.onForward(),
  },
  { kind: 'separator', id: 'sep-triage' },
  {
    id: 'archive',
    label: 'Archive',
    scope: 'batch',
    visible: ({ target }) => target.allowed.has('archive'),
    disabled: ({ target }) => target.pending,
    onSelect: ({ target }) => target.onArchive(),
  },
  {
    id: 'move-to-inbox',
    label: 'Move to Inbox',
    scope: 'batch',
    visible: ({ target }) => target.allowed.has('move_to_inbox'),
    disabled: ({ target }) => target.pending,
    onSelect: ({ target }) => target.onMoveToInbox(),
  },
  {
    id: 'pin',
    label: ({ target }) => (target.allPinned ? 'Unpin' : 'Pin'),
    scope: 'batch',
    visible: ({ target }) => target.allowed.has('pin') || target.allowed.has('unpin'),
    disabled: ({ target }) => target.pending,
    onSelect: ({ target }) => target.onPin(),
  },
  {
    id: 'flag',
    label: ({ target }) => (target.allFlagged ? 'Unstar' : 'Star'),
    scope: 'batch',
    visible: ({ target }) => target.allowed.has('flag') || target.allowed.has('unflag'),
    disabled: ({ target }) => target.pending,
    onSelect: ({ target }) => target.onFlag(),
  },
  {
    id: 'toggle-read',
    label: ({ target }) => (target.anyUnread ? 'Mark read' : 'Mark unread'),
    scope: 'batch',
    visible: ({ target }) => target.allowed.has('mark_read') || target.allowed.has('mark_unread'),
    disabled: ({ target }) => target.pending,
    onSelect: ({ target }) => target.onToggleRead(),
  },
  {
    id: 'snooze',
    label: 'Snooze',
    scope: 'batch',
    visible: ({ target }) => target.canSnooze,
    disabled: ({ target }) => target.pending,
    onSelect: ({ target }) => target.onSnooze(),
  },
  {
    id: 'move',
    label: 'Move',
    scope: 'batch',
    disabled: ({ target }) => target.pending,
    onSelect: ({ target }) => target.onMove(),
  },
  {
    id: 'mail-views',
    label: 'Mail views…',
    scope: 'batch',
    visible: ({ target }) => target.canEditViews,
    disabled: ({ target }) => target.pending,
    onSelect: ({ target }) => target.onEditViews(),
  },
  {
    id: 'vip',
    label: ({ target }) => (target.allVIP ? 'Remove from VIP' : 'Mark as VIP'),
    scope: 'batch',
    visible: ({ target }) => Boolean(target.canToggleVIP && target.onToggleVIP),
    disabled: ({ target }) => target.pending,
    onSelect: ({ target }) => target.onToggleVIP?.(),
  },
  {
    id: 'remove-from-view',
    label: ({ target }) => `Remove from ${target.currentMailViewName ?? 'view'}`,
    scope: 'batch',
    visible: ({ target }) => Boolean(target.canEditViews && target.currentMailViewName && target.onRemoveFromCurrentView),
    disabled: ({ target }) => target.pending,
    onSelect: ({ target }) => target.onRemoveFromCurrentView?.(),
  },
  { kind: 'separator', id: 'sep-cross-pillar' },
  {
    id: 'add-to-tasks-new',
    label: 'Add to Tasks: New task',
    scope: 'single',
    visible: ({ target }) => target.canAddToTasks,
    onSelect: ({ target }) => target.onAddToTasksNew(),
  },
  {
    id: 'add-to-tasks-existing',
    label: 'Add to a task…',
    scope: 'single',
    visible: ({ target }) => target.canAddToTasks,
    onSelect: ({ target }) => target.onAddToTasksExisting(),
  },
  {
    id: 'add-to-calendar',
    label: 'Add to calendar',
    scope: 'single',
    visible: ({ target }) => target.canAddToCalendar,
    onSelect: ({ target }) => target.onAddToCalendar(),
  },
  { kind: 'separator', id: 'sep-utilities' },
  {
    id: 'create-rule',
    label: 'Create rule…',
    scope: 'single',
    visible: ({ target }) => target.canCreateRule,
    onSelect: ({ target }) => target.onCreateRule(),
  },
  {
    id: 'print',
    label: 'Print',
    scope: 'single',
    visible: ({ target }) => target.canPrint,
    onSelect: ({ target }) => target.onPrint(),
  },
  { kind: 'separator', id: 'sep-destructive' },
  {
    id: 'spam',
    label: ({ target }) => (target.allowed.has('not_spam') ? 'Not spam' : 'Spam'),
    scope: 'batch',
    visible: ({ target }) => target.allowed.has('spam') || target.allowed.has('not_spam'),
    disabled: ({ target }) => target.pending,
    onSelect: ({ target }) => target.onSpam(),
  },
  {
    id: 'trash',
    label: 'Move to Trash',
    scope: 'batch',
    tone: 'danger',
    visible: ({ target }) => target.allowed.has('trash'),
    disabled: ({ target }) => target.pending,
    onSelect: ({ target }) => target.onTrash(),
  },
  {
    id: 'delete',
    label: 'Delete permanently',
    scope: 'batch',
    tone: 'danger',
    visible: ({ target }) => target.allowed.has('delete'),
    disabled: ({ target }) => target.pending,
    onSelect: ({ target }) => target.onDelete(),
  },
]);

/**
 * The selection bar that replaces the Pillar bar at the exact same ~44px height
 * while two or more rows are selected (or while in touch multi-select mode):
 * how many ("N selected" on desktop, "N selected · Done" on touch), the same
 * toolbar the reader has acting on all of them, and a way to clear selection.
 */
export function MailBulkBar({
  count,
  touchMode = false,
  leading,
  onClear,
  ...bar
}: {
  count: number;
  touchMode?: boolean;
  leading?: ReactNode;
  onClear: () => void;
} & Omit<ComponentProps<typeof MailThreadBar>, 'label' | 'onToggleRead'>) {
  return (
    <PillarBar selecting overlay className="mail-bulk-bar" data-testid="mail-bulk-bar">
      {leading}
      <SelectionCount count={count} touchMode={touchMode} onDone={onClear} />
      <MailThreadBar
        {...bar}
        label="Selected messages"
        onToggleRead={() => bar.onAction(bar.unread ? 'mark_read' : 'mark_unread')}
      />
      {!touchMode && (
        <IconButton
          icon={X}
          label="Clear selection"
          className="pillar-bar-selection-clear"
          onClick={onClear}
        />
      )}
    </PillarBar>
  );
}
