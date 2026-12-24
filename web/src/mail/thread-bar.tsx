import {
  Archive,
  CalendarPlus,
  Clock,
  Code2,
  Crown,
  Ellipsis,
  Filter,
  FolderInput,
  Forward,
  Inbox,
  Layers,
  ListTodo,
  Reply,
  ReplyAll,
  MailCheck,
  MailOpen,
  Pin,
  Printer,
  ShieldAlert,
  ShieldCheck,
  Star,
  Trash2,
  X,
  XCircle,
  type LucideIcon,
} from 'lucide-react';
import { Fragment, useCallback, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { IconButton } from '../components/ui/icon-button';
import { Menu, MenuItem, MenuSeparator, MenuTrigger } from '../components/ui/menu';
import { replyTarget, useReplyStarter, type ReplySource } from './compose/reply';
import type { ShortcutActionId } from '../shortcuts/registry';
import {
  computeThreadBarLayout,
  type ThreadBarGroup,
  type ThreadBarLayoutResult,
  type ThreadBarMeasureItem,
  type ThreadBarTier,
} from './thread-bar-overflow';
import type { MailMessageAction } from './triage-api';
import './thread-bar.css';

export type ShortcutBindings = Partial<Record<ShortcutActionId, string>>;

interface MailThreadBarProps {
  /** Names the toolbar, such as "Conversation actions" or "Selected messages". */
  label: string;
  available: ReadonlySet<MailMessageAction>;
  /** Every target is pinned, so Pin unpins. */
  pinned: boolean;
  /** Every target is starred, so Star unstars. */
  flagged: boolean;
  /** Some target is unread, so the read button marks read. */
  unread: boolean;
  pending: boolean;
  /** The User's keys for the actions, shown in the tooltips. */
  shortcuts: ShortcutBindings;
  onAction: (action: MailMessageAction) => void;
  onToggleRead: () => void;
  /** Opens the folder picker (V). */
  onMove?: () => void;
  /** The Snooze menu, or nothing when this mail can't be snoozed. */
  snooze?: ReactNode;
  /** Cross-Pillar "Add to Tasks" menu for the active email message. */
  addToTasks?: ReactNode;
  /** Phone More-menu items for "Add to Tasks" on narrow viewports. */
  addToTasksPhoneItems?: ReactNode;
  /** Cross-Pillar "Add to calendar" action navigating to `/calendar` with subject + sender. */
  onAddToCalendar?: () => void;
  /** Opens the Mail Views override picker (`l`). */
  onMailViews?: () => void;
  /** Where the Mail Views action sits on desktop: `menu-only` in the reader `⋯` overflow (default), or `inline` in the bulk selection bar. */
  mailViewsPlacement?: 'menu-only' | 'inline';
  /** One-click Mark as VIP / Remove from VIP action for the targeted sender(s). */
  vipAction?: { isVIP: boolean; onToggle: () => void };
  /** Where the VIP toggle sits on desktop: `menu-only` in the reader `⋯` overflow (default), or `inline` in the bulk selection bar. */
  vipPlacement?: 'menu-only' | 'inline';
  /** Direct one-click removal when viewing a Mail View that accepts overrides. */
  removeFromView?: { name: string; onRemove: () => void };
  /** Opens the shared Mail Rule dialog pre-filled from the active message. */
  onCreateRule?: () => void;
  onViewSource?: () => void;
  onPrint?: () => void;
  /**
   * On a phone the bar sits at the bottom of the open message, in place of
   * the tab bar: Archive, Trash, Snooze, Reply and More. Reply answers the
   * newest of `messages`.
   */
  phone?: { userID: string; threadID: string; messages: readonly ReplySource[] };
}

type Slot = { action: MailMessageAction; label: string; icon: LucideIcon; tone?: 'danger' };

const archiveSlot: Slot = { action: 'archive', label: 'Archive', icon: Archive };
const notSpamSlot: Slot = { action: 'not_spam', label: 'Not spam', icon: ShieldCheck };
const moveToInboxSlot: Slot = { action: 'move_to_inbox', label: 'Move to Inbox', icon: Inbox };
const trashSlot: Slot = { action: 'trash', label: 'Trash', icon: Trash2 };
const deleteSlot: Slot = { action: 'delete', label: 'Delete permanently', icon: XCircle, tone: 'danger' };

const groupLabels: Record<ThreadBarGroup, string> = {
  move: 'Move',
  mark: 'Mark',
  secondary: 'Other',
};

type DesktopActionID =
  | 'primary'
  | 'trash'
  | 'move'
  | 'move_to_inbox'
  | 'snooze'
  | 'add_to_tasks'
  | 'add_to_calendar'
  | 'pin'
  | 'flag'
  | 'toggle_read'
  | 'spam'
  | 'delete_secondary'
  | 'print'
  | 'mail_views'
  | 'vip'
  | 'remove_from_view'
  | 'create_rule'
  | 'view_source';

type DesktopAction =
  | {
      id: DesktopActionID;
      group: ThreadBarGroup;
      tier?: 'inline';
      labelled?: boolean;
      renderInline: () => ReactNode;
      renderMenuItem: () => ReactNode;
    }
  | {
      id: DesktopActionID;
      group: ThreadBarGroup;
      tier: 'menu-only';
      labelled?: false;
      renderMenuItem: () => ReactNode;
    };

/**
 * One row of icon buttons for the open conversation, or for the checked rows:
 * Archive, Trash, Move | Snooze, Star, Mark read | Spam, Print | ⋯ (View source).
 * Leading move slots stay predictable across folders: in Spam the first button
 * is Not spam, in Archive it is Move to Inbox, and in Trash the second is
 * Delete permanently; in Trash, custom folders, and mixed views where both Archive
 * and Move to Inbox apply, Move to Inbox appears at the end of the Move group.
 * As the reader pane narrows, primary labels fold away first and lower-priority
 * actions move into `⋯` ("More actions") so no control ever wraps or clips.
 * Menu-only actions such as View source always live in `⋯` and reserve its
 * width permanently.
 */
export function MailThreadBar(props: MailThreadBarProps) {
  return props.phone ? <MailPhoneBar {...props} phone={props.phone} /> : <MailDesktopBar {...props} />;
}

function MailDesktopBar({
  label,
  available,
  pinned,
  flagged,
  unread,
  pending,
  shortcuts,
  onAction,
  onToggleRead,
  onMove,
  snooze,
  addToTasks,
  onAddToCalendar,
  onMailViews,
  mailViewsPlacement = 'menu-only',
  vipAction,
  vipPlacement = 'menu-only',
  removeFromView,
  onCreateRule,
  onViewSource,
  onPrint,
}: MailThreadBarProps) {
  const barRef = useRef<HTMLDivElement>(null);
  const measureRef = useRef<HTMLDivElement>(null);
  const snoozeHostRef = useRef<HTMLSpanElement>(null);
  const addToTasksHostRef = useRef<HTMLSpanElement>(null);

  const first = available.has('not_spam')
    ? notSpamSlot
    : !available.has('archive') && available.has('move_to_inbox')
      ? moveToInboxSlot
      : archiveSlot;
  const second = !available.has('trash') && available.has('delete') ? deleteSlot : trashSlot;
  const hasExtraMoveToInbox = first !== moveToInboxSlot && available.has('move_to_inbox');
  const hasSpam = available.has('spam');
  const hasSecondaryDelete = second !== deleteSlot && available.has('delete');

  const openSnoozeFromOverflow = useCallback(() => {
    const trigger = snoozeHostRef.current?.querySelector<HTMLButtonElement>('button');
    if (!trigger) return;
    // Wait a frame so Base UI finishes dismissing the overflow menu before the native popover opens.
    requestAnimationFrame(() => trigger.click());
  }, []);

  const openAddToTasksFromOverflow = useCallback(() => {
    const trigger = addToTasksHostRef.current?.querySelector<HTMLButtonElement>('button');
    if (!trigger) return;
    requestAnimationFrame(() => trigger.click());
  }, []);

  const slotButton = (slot: Slot, shortcut: ShortcutActionId | undefined, className?: string) => {
    const enabled = available.has(slot.action);
    return (
      <IconButton
        icon={slot.icon}
        label={slot.label}
        shortcut={shortcut ? shortcuts[shortcut] : undefined}
        tone={slot.tone}
        className={className}
        aria-disabled={!enabled || pending || undefined}
        onClick={() => enabled && !pending && onAction(slot.action)}
      />
    );
  };

  const slotMenuItem = (slot: Slot) => {
    const enabled = available.has(slot.action);
    return (
      <MenuItem
        key={slot.action}
        className="menu-item"
        data-danger={slot.tone === 'danger' ? 'true' : undefined}
        disabled={!enabled || pending}
        onClick={() => enabled && !pending && onAction(slot.action)}
      >
        <slot.icon size={16} strokeWidth={1.5} aria-hidden="true" />
        {slot.label}
      </MenuItem>
    );
  };

  // Fixed priority order: highest-frequency triage actions first, diagnostic
  // and infrequent actions last so they collapse into `⋯` first.
  const actions: DesktopAction[] = [
    {
      id: 'primary',
      group: 'move',
      labelled: true,
      renderInline: () => slotButton(first, first === archiveSlot ? 'mail.archive' : undefined, 'mail-bar-labelled'),
      renderMenuItem: () => slotMenuItem(first),
    },
    {
      id: 'trash',
      group: 'move',
      labelled: true,
      renderInline: () => slotButton(second, second === trashSlot ? 'mail.trash' : undefined, 'mail-bar-labelled'),
      renderMenuItem: () => slotMenuItem(second),
    },
  ];

  if (onMove) {
    actions.push({
      id: 'move',
      group: 'move',
      labelled: true,
      renderInline: () => (
        <IconButton
          icon={FolderInput}
          label="Move"
          aria-label="Move to folder"
          shortcut={shortcuts['mail.move']}
          className="mail-bar-labelled"
          aria-disabled={pending || undefined}
          onClick={() => !pending && onMove()}
        />
      ),
      renderMenuItem: () => (
        <MenuItem key="move" className="menu-item" disabled={pending} onClick={onMove}>
          <FolderInput size={16} strokeWidth={1.5} aria-hidden="true" />
          Move to folder
        </MenuItem>
      ),
    });
  }

  if (hasExtraMoveToInbox) {
    actions.push({
      id: 'move_to_inbox',
      group: 'move',
      labelled: true,
      renderInline: () => slotButton(moveToInboxSlot, undefined, 'mail-bar-labelled'),
      renderMenuItem: () => slotMenuItem(moveToInboxSlot),
    });
  }

  actions.push(
    {
      id: 'snooze',
      group: 'mark',
      renderInline: () => (
        <span ref={snoozeHostRef} className="mail-thread-bar-snooze-slot">
          {snooze ?? <IconButton icon={Clock} label="Snooze" aria-disabled="true" />}
        </span>
      ),
      renderMenuItem: () => (
        <MenuItem key="snooze" className="menu-item" disabled={!snooze || pending} onClick={openSnoozeFromOverflow}>
          <Clock size={16} strokeWidth={1.5} aria-hidden="true" />
          Snooze
        </MenuItem>
      ),
    },
    ...(addToTasks
      ? [
          {
            id: 'add_to_tasks' as const,
            group: 'mark' as const,
            renderInline: () => (
              <span ref={addToTasksHostRef} className="mail-thread-bar-tasks-slot">
                {addToTasks}
              </span>
            ),
            renderMenuItem: () => (
              <MenuItem key="add_to_tasks" className="menu-item" onClick={openAddToTasksFromOverflow}>
                <ListTodo size={16} strokeWidth={1.5} aria-hidden="true" />
                Add to Tasks
              </MenuItem>
            ),
          },
        ]
      : []),
    ...(onAddToCalendar
      ? [
          {
            id: 'add_to_calendar' as const,
            group: 'mark' as const,
            renderInline: () => (
              <IconButton
                icon={CalendarPlus}
                label="Add to calendar"
                data-testid="mail-add-to-calendar"
                onClick={onAddToCalendar}
              />
            ),
            renderMenuItem: () => (
              <MenuItem key="add_to_calendar" className="menu-item" onClick={onAddToCalendar}>
                <CalendarPlus size={16} strokeWidth={1.5} aria-hidden="true" />
                Add to calendar
              </MenuItem>
            ),
          },
        ]
      : []),
    {
      id: 'pin',
      group: 'mark',
      renderInline: () => (
        <IconButton
          icon={Pin}
          label="Pin"
          aria-pressed={pinned}
          aria-disabled={pending || undefined}
          className="mail-bar-pin"
          onClick={() => !pending && onAction(pinned ? 'unpin' : 'pin')}
        />
      ),
      renderMenuItem: () => (
        <MenuItem key="pin" className="menu-item" disabled={pending} onClick={() => onAction(pinned ? 'unpin' : 'pin')}>
          <Pin size={16} strokeWidth={1.5} aria-hidden="true" />
          {pinned ? 'Unpin' : 'Pin'}
        </MenuItem>
      ),
    },
    {
      id: 'flag',
      group: 'mark',
      renderInline: () => (
        <IconButton
          icon={Star}
          label={flagged ? 'Unstar' : 'Star'}
          aria-label="Star"
          shortcut={shortcuts['mail.flag']}
          aria-pressed={flagged}
          className="mail-bar-flag"
          onClick={() => onAction(flagged ? 'unflag' : 'flag')}
        />
      ),
      renderMenuItem: () => (
        <MenuItem key="flag" className="menu-item" disabled={pending} onClick={() => onAction(flagged ? 'unflag' : 'flag')}>
          <Star
            size={16}
            strokeWidth={1.5}
            className="mail-bar-flag-icon"
            data-starred={flagged ? 'true' : 'false'}
            aria-hidden="true"
          />
          {flagged ? 'Unstar' : 'Star'}
        </MenuItem>
      ),
    },
    {
      id: 'toggle_read',
      group: 'mark',
      renderInline: () => (
        <IconButton
          icon={unread ? MailCheck : MailOpen}
          label={unread ? 'Mark read' : 'Mark unread'}
          shortcut={shortcuts['mail.toggleRead']}
          onClick={onToggleRead}
        />
      ),
      renderMenuItem: () => (
        <MenuItem key="toggle_read" className="menu-item" onClick={onToggleRead}>
          {unread ? <MailCheck size={16} strokeWidth={1.5} aria-hidden="true" /> : <MailOpen size={16} strokeWidth={1.5} aria-hidden="true" />}
          {unread ? 'Mark read' : 'Mark unread'}
        </MenuItem>
      ),
    },
    ...(onMailViews && mailViewsPlacement === 'inline'
      ? [
          {
            id: 'mail_views' as const,
            group: 'mark' as const,
            renderInline: () => (
              <IconButton
                icon={Layers}
                label="Mail views"
                shortcut={shortcuts['mail.views']}
                data-testid="mail-bar-views"
                aria-disabled={pending || undefined}
                onClick={() => !pending && onMailViews()}
              />
            ),
            renderMenuItem: () => (
              <MenuItem key="mail_views" className="menu-item" disabled={pending} onClick={onMailViews}>
                <Layers size={16} strokeWidth={1.5} aria-hidden="true" />
                Mail views…
              </MenuItem>
            ),
          },
        ]
      : []),
    ...(vipAction && vipPlacement === 'inline'
      ? [
          {
            id: 'vip' as const,
            group: 'mark' as const,
            renderInline: () => (
              <IconButton
                icon={Crown}
                label={vipAction.isVIP ? 'Remove from VIP' : 'Mark as VIP'}
                aria-pressed={vipAction.isVIP}
                data-testid="mail-bar-vip"
                aria-disabled={pending || undefined}
                onClick={() => !pending && vipAction.onToggle()}
              />
            ),
            renderMenuItem: () => (
              <MenuItem key="vip" className="menu-item" disabled={pending} onClick={vipAction.onToggle}>
                <Crown size={16} strokeWidth={1.5} aria-hidden="true" />
                {vipAction.isVIP ? 'Remove from VIP' : 'Mark as VIP'}
              </MenuItem>
            ),
          },
        ]
      : []),
  );

  if (hasSpam) {
    const spamSlot: Slot = { action: 'spam', label: 'Spam', icon: ShieldAlert };
    actions.push({
      id: 'spam',
      group: 'secondary',
      renderInline: () => slotButton(spamSlot, undefined),
      renderMenuItem: () => slotMenuItem(spamSlot),
    });
  }

  if (hasSecondaryDelete) {
    actions.push({
      id: 'delete_secondary',
      group: 'secondary',
      renderInline: () => slotButton(deleteSlot, undefined),
      renderMenuItem: () => slotMenuItem(deleteSlot),
    });
  }

  if (onPrint) {
    actions.push({
      id: 'print',
      group: 'secondary',
      renderInline: () => <IconButton icon={Printer} label="Print" onClick={onPrint} />,
      renderMenuItem: () => (
        <MenuItem key="print" className="menu-item" onClick={onPrint}>
          <Printer size={16} strokeWidth={1.5} aria-hidden="true" />
          Print
        </MenuItem>
      ),
    });
  }

  if (onMailViews && mailViewsPlacement !== 'inline') {
    actions.push({
      id: 'mail_views',
      group: 'secondary',
      tier: 'menu-only',
      renderMenuItem: () => (
        <MenuItem key="mail_views" className="menu-item" disabled={pending} onClick={onMailViews}>
          <Layers size={16} strokeWidth={1.5} aria-hidden="true" />
          Mail views…
        </MenuItem>
      ),
    });
  }

  if (vipAction && vipPlacement !== 'inline') {
    actions.push({
      id: 'vip',
      group: 'secondary',
      tier: 'menu-only',
      renderMenuItem: () => (
        <MenuItem key="vip" className="menu-item" disabled={pending} onClick={vipAction.onToggle}>
          <Crown size={16} strokeWidth={1.5} aria-hidden="true" />
          {vipAction.isVIP ? 'Remove from VIP' : 'Mark as VIP'}
        </MenuItem>
      ),
    });
  }

  if (removeFromView) {
    actions.push({
      id: 'remove_from_view',
      group: 'secondary',
      tier: 'menu-only',
      renderMenuItem: () => (
        <MenuItem key="remove_from_view" className="menu-item" disabled={pending} onClick={removeFromView.onRemove}>
          <X size={16} strokeWidth={1.5} aria-hidden="true" />
          Remove from {removeFromView.name}
        </MenuItem>
      ),
    });
  }

  if (onCreateRule) {
    actions.push({
      id: 'create_rule',
      group: 'secondary',
      tier: 'menu-only',
      renderMenuItem: () => (
        <MenuItem key="create_rule" className="menu-item" onClick={onCreateRule}>
          <Filter size={16} strokeWidth={1.5} aria-hidden="true" />
          Create rule…
        </MenuItem>
      ),
    });
  }

  if (onViewSource) {
    actions.push({
      id: 'view_source',
      group: 'secondary',
      tier: 'menu-only',
      renderMenuItem: () => (
        <MenuItem key="view_source" className="menu-item" onClick={onViewSource}>
          <Code2 size={16} strokeWidth={1.5} aria-hidden="true" />
          View source
        </MenuItem>
      ),
    });
  }

  const inlineCandidates = actions.filter((action): action is Extract<DesktopAction, { renderInline: () => ReactNode }> => action.tier !== 'menu-only');
  const menuOnlyActions = actions.filter((action) => action.tier === 'menu-only');

  const actionSpec = useMemo(
    () =>
      actions.map((action) => ({
        id: action.id,
        group: action.group,
        labelled: Boolean(action.labelled),
        tier: (action.tier ?? 'inline') as ThreadBarTier,
      })),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [
      first.label,
      second.label,
      Boolean(onMove),
      hasExtraMoveToInbox,
      Boolean(addToTasks),
      Boolean(onAddToCalendar),
      hasSpam,
      hasSecondaryDelete,
      Boolean(onPrint),
      Boolean(onMailViews),
      mailViewsPlacement,
      Boolean(vipAction),
      vipPlacement,
      Boolean(removeFromView),
      Boolean(onCreateRule),
      Boolean(onViewSource),
    ],
  );

  const [layout, setLayout] = useState<ThreadBarLayoutResult>(() => ({
    inlineCount: inlineCandidates.length,
    showLabels: false,
    separatorBeforeOverflow:
      menuOnlyActions.length > 0 &&
      inlineCandidates.length > 0 &&
      inlineCandidates[inlineCandidates.length - 1]!.group !== menuOnlyActions[0]!.group,
    hasOverflow: menuOnlyActions.length > 0,
  }));

  const measure = useCallback(() => {
    const barEl = barRef.current;
    const probeEl = measureRef.current;
    if (!barEl || !probeEl) return;

    const availableWidth = Math.floor(barEl.getBoundingClientRect().width);
    if (availableWidth <= 0) return;

    const controlEl = probeEl.querySelector<HTMLElement>('[data-probe="control"]');
    const sepEl = probeEl.querySelector<HTMLElement>('[data-probe="sep"]');
    const controlWidth = Math.ceil(controlEl?.getBoundingClientRect().width || 32);

    let separatorWidth = 9;
    if (sepEl) {
      const sepStyle = getComputedStyle(sepEl);
      const ml = parseFloat(sepStyle.marginLeft) || 0;
      const mr = parseFloat(sepStyle.marginRight) || 0;
      separatorWidth = Math.ceil(sepEl.getBoundingClientRect().width + ml + mr);
    }

    const barStyle = getComputedStyle(barEl);
    const gap = Math.ceil(parseFloat(barStyle.columnGap || barStyle.gap) || 4);

    const measureItems: ThreadBarMeasureItem[] = actionSpec.map((item) => {
      let labelledWidth: number | undefined;
      if (item.labelled) {
        const el = probeEl.querySelector<HTMLElement>(`[data-probe="${item.id}"]`);
        const measured = el ? Math.ceil(el.getBoundingClientRect().width) : 0;
        if (measured > 0) labelledWidth = measured;
      }
      return {
        id: item.id,
        group: item.group,
        compactWidth: controlWidth,
        labelledWidth,
        tier: item.tier,
      };
    });

    const next = computeThreadBarLayout(measureItems, {
      availableWidth,
      overflowButtonWidth: controlWidth,
      gap,
      separatorWidth,
    });

    setLayout((prev) =>
      prev.inlineCount === next.inlineCount &&
      prev.showLabels === next.showLabels &&
      prev.separatorBeforeOverflow === next.separatorBeforeOverflow &&
      prev.hasOverflow === next.hasOverflow
        ? prev
        : next,
    );
  }, [actionSpec]);

  useLayoutEffect(() => {
    measure();
    const barEl = barRef.current;
    const probeEl = measureRef.current;
    if (!barEl || typeof ResizeObserver === 'undefined') return;

    const observer = new ResizeObserver(measure);
    observer.observe(barEl);
    if (probeEl) observer.observe(probeEl);

    let cancelled = false;
    void document.fonts?.ready.then(() => {
      if (!cancelled) measure();
    });

    return () => {
      cancelled = true;
      observer.disconnect();
    };
  }, [measure]);

  const inlineCount = Math.min(layout.inlineCount, inlineCandidates.length);
  const inlineActions = inlineCandidates.slice(0, inlineCount);
  const overflowActions: DesktopAction[] = [...inlineCandidates.slice(inlineCount), ...menuOnlyActions];
  const snoozeInline = inlineActions.some((action) => action.id === 'snooze');
  const addToTasksInline = inlineActions.some((action) => action.id === 'add_to_tasks');

  const inlineGroups: { group: ThreadBarGroup; items: Extract<DesktopAction, { renderInline: () => ReactNode }>[] }[] = [];
  for (const action of inlineActions) {
    const last = inlineGroups[inlineGroups.length - 1];
    if (last && last.group === action.group) {
      last.items.push(action);
    } else {
      inlineGroups.push({ group: action.group, items: [action] });
    }
  }

  return (
    <div
      ref={barRef}
      className="mail-thread-bar"
      role="toolbar"
      aria-label={label}
      data-testid="mail-thread-bar"
      data-labelled={layout.showLabels ? 'true' : undefined}
      data-overflow-count={overflowActions.length}
    >
      {/* Hidden intrinsic-size probe used to measure exact live button/separator widths. */}
      <div ref={measureRef} className="mail-thread-bar-measure" aria-hidden="true">
        <span data-probe="control" className="ui-icon-button">
          <Ellipsis size={16} strokeWidth={1.5} />
        </span>
        <span data-probe="sep" className="mail-thread-bar-sep" />
        <span data-probe="primary" className="ui-icon-button mail-bar-labelled">
          <first.icon size={16} strokeWidth={1.5} />
          <span className="ui-icon-button-label">{first.label}</span>
        </span>
        <span data-probe="trash" className="ui-icon-button mail-bar-labelled">
          <second.icon size={16} strokeWidth={1.5} />
          <span className="ui-icon-button-label">{second.label}</span>
        </span>
        {onMove && (
          <span data-probe="move" className="ui-icon-button mail-bar-labelled">
            <FolderInput size={16} strokeWidth={1.5} />
            <span className="ui-icon-button-label">Move</span>
          </span>
        )}
        {hasExtraMoveToInbox && (
          <span data-probe="move_to_inbox" className="ui-icon-button mail-bar-labelled">
            <Inbox size={16} strokeWidth={1.5} />
            <span className="ui-icon-button-label">{moveToInboxSlot.label}</span>
          </span>
        )}
      </div>

      {inlineGroups.map((section, index) => (
        <Fragment key={section.group}>
          {index > 0 && <span className="mail-thread-bar-sep" role="separator" aria-orientation="vertical" />}
          <div className="mail-thread-bar-group" role="group" aria-label={groupLabels[section.group]}>
            {section.items.map((action) => (
              <Fragment key={action.id}>{action.renderInline()}</Fragment>
            ))}
          </div>
        </Fragment>
      ))}

      {/* Keep SnoozeMenu mounted when Snooze folds into overflow so its popover, dialog, and B shortcut stay live. */}
      {!snoozeInline && snooze && (
        <span ref={snoozeHostRef} className="mail-thread-bar-snooze-parked">
          {snooze}
        </span>
      )}

      {/* Keep AddToTasksMenu mounted when folded into overflow so its menu and picker dialog stay live. */}
      {!addToTasksInline && addToTasks && (
        <span ref={addToTasksHostRef} className="mail-thread-bar-tasks-parked" aria-hidden="true">
          {addToTasks}
        </span>
      )}

      {layout.hasOverflow && overflowActions.length > 0 && (
        <>
          {layout.separatorBeforeOverflow && (
            <span className="mail-thread-bar-sep" role="separator" aria-orientation="vertical" />
          )}
          <Menu
            side="bottom"
            trigger={<MenuTrigger render={<IconButton icon={Ellipsis} label="More actions" />} />}
          >
            {overflowActions.map((action, index) => (
              <Fragment key={action.id}>
                {index > 0 && overflowActions[index - 1]!.group !== action.group && (
                  <MenuSeparator className="menu-separator" />
                )}
                {action.renderMenuItem()}
              </Fragment>
            ))}
          </Menu>
        </>
      )}
    </div>
  );
}

/**
 * The open message's bar on a phone: the moves a thumb needs most, each with
 * its name, and every other action under More.
 */
function MailPhoneBar({
  label,
  available,
  pinned,
  flagged,
  unread,
  pending,
  onAction,
  onToggleRead,
  onMove,
  snooze,
  addToTasksPhoneItems,
  onAddToCalendar,
  onMailViews,
  vipAction,
  removeFromView,
  onCreateRule,
  onViewSource,
  onPrint,
  phone,
}: MailThreadBarProps & { phone: NonNullable<MailThreadBarProps['phone']> }) {
  const reply = useReplyStarter(phone.userID, phone.threadID);
  const target = replyTarget(phone.messages);
  const canReply = reply.canSend && !reply.opening && target !== null;
  const first = available.has('not_spam')
    ? notSpamSlot
    : !available.has('archive') && available.has('move_to_inbox')
      ? moveToInboxSlot
      : archiveSlot;
  const second = !available.has('trash') && available.has('delete') ? deleteSlot : trashSlot;
  const hasExtraMoveToInbox = first !== moveToInboxSlot && available.has('move_to_inbox');
  const more: Slot[] = [];
  if (available.has('spam')) more.push({ action: 'spam', label: 'Spam', icon: ShieldAlert });
  if (second !== deleteSlot && available.has('delete')) more.push(deleteSlot);

  const slotButton = (slot: Slot) => {
    const enabled = available.has(slot.action);
    return (
      <button
        type="button"
        className="mail-phone-action"
        data-tone={slot.tone}
        aria-disabled={!enabled || pending || undefined}
        onClick={() => enabled && !pending && onAction(slot.action)}
      >
        <slot.icon size={20} strokeWidth={1.5} aria-hidden="true" />
        <span>{slot.label}</span>
      </button>
    );
  };

  return (
    <div className="mail-phone-bar" role="toolbar" aria-label={label} data-testid="mail-thread-bar">
      {slotButton(first)}
      {slotButton(second)}
      {snooze && <span className="mail-phone-snooze">{snooze}</span>}
      <button
        type="button"
        className="mail-phone-action"
        aria-disabled={!canReply || undefined}
        title={reply.explanation || undefined}
        onClick={() => canReply && reply.start('reply', target)}
      >
        <Reply size={20} strokeWidth={1.5} aria-hidden="true" />
        <span>Reply</span>
      </button>
      <Menu
        side="top"
        trigger={(
          <MenuTrigger render={(
            <button type="button" className="mail-phone-action" aria-label="More actions">
              <Ellipsis size={20} strokeWidth={1.5} aria-hidden="true" />
              <span aria-hidden="true">More</span>
            </button>
          )} />
        )}
      >
        <MenuItem className="menu-item" disabled={!canReply} onClick={() => target && reply.start('reply_all', target)}>
          <ReplyAll size={16} strokeWidth={1.5} aria-hidden="true" />
          Reply all
        </MenuItem>
        <MenuItem className="menu-item" disabled={!canReply} onClick={() => target && reply.start('forward', target)}>
          <Forward size={16} strokeWidth={1.5} aria-hidden="true" />
          Forward
        </MenuItem>
        <MenuSeparator className="menu-separator" />
        {(addToTasksPhoneItems || onAddToCalendar) && (
          <>
            {addToTasksPhoneItems}
            {onAddToCalendar && (
              <MenuItem className="menu-item" onClick={onAddToCalendar}>
                <CalendarPlus size={16} strokeWidth={1.5} aria-hidden="true" />
                Add to calendar
              </MenuItem>
            )}
            <MenuSeparator className="menu-separator" />
          </>
        )}
        {hasExtraMoveToInbox && (
          <MenuItem className="menu-item" disabled={pending} onClick={() => onAction('move_to_inbox')}>
            <Inbox size={16} strokeWidth={1.5} aria-hidden="true" />
            Move to Inbox
          </MenuItem>
        )}
        {onMove && (
          <MenuItem className="menu-item" disabled={pending} onClick={onMove}>
            <FolderInput size={16} strokeWidth={1.5} aria-hidden="true" />
            Move to folder
          </MenuItem>
        )}
        {onMailViews && (
          <MenuItem className="menu-item" disabled={pending} onClick={onMailViews}>
            <Layers size={16} strokeWidth={1.5} aria-hidden="true" />
            Mail views…
          </MenuItem>
        )}
        {vipAction && (
          <MenuItem className="menu-item" disabled={pending} onClick={vipAction.onToggle}>
            <Crown size={16} strokeWidth={1.5} aria-hidden="true" />
            {vipAction.isVIP ? 'Remove from VIP' : 'Mark as VIP'}
          </MenuItem>
        )}
        {removeFromView && (
          <MenuItem className="menu-item" disabled={pending} onClick={removeFromView.onRemove}>
            <X size={16} strokeWidth={1.5} aria-hidden="true" />
            Remove from {removeFromView.name}
          </MenuItem>
        )}
        <MenuItem className="menu-item" disabled={pending} onClick={() => onAction(pinned ? 'unpin' : 'pin')}>
          <Pin size={16} strokeWidth={1.5} aria-hidden="true" />
          {pinned ? 'Unpin' : 'Pin'}
        </MenuItem>
        <MenuItem className="menu-item" disabled={pending} onClick={() => onAction(flagged ? 'unflag' : 'flag')}>
          <Star
            size={16}
            strokeWidth={1.5}
            className="mail-bar-flag-icon"
            data-starred={flagged ? 'true' : 'false'}
            aria-hidden="true"
          />
          {flagged ? 'Unstar' : 'Star'}
        </MenuItem>
        <MenuItem className="menu-item" onClick={onToggleRead}>
          {unread ? <MailCheck size={16} strokeWidth={1.5} aria-hidden="true" /> : <MailOpen size={16} strokeWidth={1.5} aria-hidden="true" />}
          {unread ? 'Mark read' : 'Mark unread'}
        </MenuItem>
        {more.map((slot) => (
          <MenuItem
            key={slot.action}
            className="menu-item"
            data-danger={slot.tone === 'danger' ? 'true' : undefined}
            disabled={pending}
            onClick={() => onAction(slot.action)}
          >
            <slot.icon size={16} strokeWidth={1.5} aria-hidden="true" />
            {slot.label}
          </MenuItem>
        ))}
        {(onCreateRule || onViewSource || onPrint) && <MenuSeparator className="menu-separator" />}
        {onCreateRule && (
          <MenuItem className="menu-item" onClick={onCreateRule}>
            <Filter size={16} strokeWidth={1.5} aria-hidden="true" />
            Create rule…
          </MenuItem>
        )}
        {onViewSource && (
          <MenuItem className="menu-item" onClick={onViewSource}>
            <Code2 size={16} strokeWidth={1.5} aria-hidden="true" />
            View source
          </MenuItem>
        )}
        {onPrint && (
          <MenuItem className="menu-item" onClick={onPrint}>
            <Printer size={16} strokeWidth={1.5} aria-hidden="true" />
            Print
          </MenuItem>
        )}
      </Menu>
      {reply.failed && <span role="alert" className="sr-only">Could not start the reply. Try again.</span>}
    </div>
  );
}

/** Prints the open message or conversation, and nothing else on the page. */
export function printReader() {
  const root = document.documentElement;
  root.classList.add('mail-printing');
  const done = () => {
    root.classList.remove('mail-printing');
    window.removeEventListener('afterprint', done);
  };
  window.addEventListener('afterprint', done);
  window.print();
}
