/*
 * The Workspace Header's notifications slot, between + New and the User menu.
 *
 * Shows a compact Notification Bell icon button with a quiet attention dot when
 * active alerts exist, opening a grouped popover for Calendar reminders, sync
 * errors, storage warnings, and Admin notices.
 */
import { Tooltip } from '@base-ui/react/tooltip';
import { Link } from '@tanstack/react-router';
import { Bell, CalendarClock, ChevronRight, HardDrive, RefreshCwOff, Send, ShieldAlert, SquareCheckBig, X } from 'lucide-react';
import { useState, type ComponentPropsWithRef } from 'react';
import { Popover } from '../components/ui/popover';
import { useIsPhone } from '../lib/phone';
import { shellNavigationProps } from './chrome';
import type { HeaderSlotProps } from './header-slots';
import {
  isNotificationDismissible,
  useWorkspaceNotifications,
  type NotificationGroupId,
  type NotificationItem,
  type NotificationTone,
} from './notifications';
import './header-notifications.css';

function GroupIcon({ group }: { group: NotificationGroupId }) {
  switch (group) {
    case 'mail':
      return <Send size={15} strokeWidth={1.6} aria-hidden="true" />;
    case 'calendar':
      return <CalendarClock size={15} strokeWidth={1.6} aria-hidden="true" />;
    case 'tasks':
      return <SquareCheckBig size={15} strokeWidth={1.6} aria-hidden="true" />;
    case 'sync':
      return <RefreshCwOff size={15} strokeWidth={1.6} aria-hidden="true" />;
    case 'storage':
      return <HardDrive size={15} strokeWidth={1.6} aria-hidden="true" />;
    case 'admin':
      return <ShieldAlert size={15} strokeWidth={1.6} aria-hidden="true" />;
  }
}

interface BellTriggerProps extends Omit<ComponentPropsWithRef<'button'>, 'children'> {
  count: number;
  tone: NotificationTone | null;
  popoverOpen: boolean;
}

function BellTrigger({ count, tone, popoverOpen, ...props }: BellTriggerProps) {
  const label = count > 0
    ? `Notifications (${count} active)`
    : 'Notifications';
  const tip = count > 0
    ? `${count} ${count === 1 ? 'notification' : 'notifications'}`
    : 'Notifications';

  return (
    <Tooltip.Root disabled={popoverOpen}>
      <Tooltip.Trigger
        render={<button type="button" />}
        {...props}
        className="header-notifications-trigger"
        data-testid="notification-bell"
        data-count={count}
        aria-label={label}
      >
        <span className="header-notifications-circle" aria-hidden="true">
          <Bell size={18} strokeWidth={1.6} aria-hidden="true" />
          {count > 0 && (
            <span
              className="header-notifications-dot"
              data-testid="notification-bell-indicator"
              data-tone={tone ?? 'info'}
              aria-hidden="true"
            />
          )}
        </span>
      </Tooltip.Trigger>
      <Tooltip.Portal>
        <Tooltip.Positioner side="bottom" sideOffset={6} className="ui-tooltip-positioner">
          <Tooltip.Popup className="ui-tooltip">
            <span>{tip}</span>
          </Tooltip.Popup>
        </Tooltip.Positioner>
      </Tooltip.Portal>
    </Tooltip.Root>
  );
}

function NotificationRow({
  item,
  onNavigate,
  onDismiss,
}: {
  item: NotificationItem;
  onNavigate: (item: NotificationItem) => void;
  onDismiss: (item: NotificationItem) => void;
}) {
  const content = (
    <>
      <span className="notifications-item-icon">
        <GroupIcon group={item.group} />
      </span>
      <span className="notifications-item-text">
        <span className="notifications-item-title">{item.title}</span>
        <span className="notifications-item-detail">{item.detail}</span>
        <span className="notifications-item-action">
          {item.actionLabel}
          <ChevronRight size={13} strokeWidth={1.75} aria-hidden="true" />
        </span>
      </span>
    </>
  );

  const handleLinkClick = (event: React.MouseEvent) => {
    if (!event.ctrlKey && !event.metaKey && !event.shiftKey && !event.altKey) {
      onNavigate(item);
    }
  };

  let link;
  switch (item.destination.to) {
    case '/mail':
      link = (
        <Link to="/mail" search={item.destination.search} className="notifications-item-link" onClick={handleLinkClick}>
          {content}
        </Link>
      );
      break;
    case '/calendar':
      link = (
        <Link to="/calendar" search={item.destination.search} className="notifications-item-link" onClick={handleLinkClick}>
          {content}
        </Link>
      );
      break;
    case '/tasks/$taskRef':
      link = (
        <Link
          to="/tasks/$taskRef"
          params={item.destination.params}
          className="notifications-item-link"
          onClick={handleLinkClick}
        >
          {content}
        </Link>
      );
      break;
    case '/settings/mail':
      link = (
        <Link
          to="/settings/mail"
          hash={item.destination.hash}
          className="notifications-item-link"
          onClick={handleLinkClick}
        >
          {content}
        </Link>
      );
      break;
    case '/settings/mail/$accountId':
      link = (
        <Link
          to="/settings/mail/$accountId"
          params={item.destination.params}
          hash={item.destination.hash}
          className="notifications-item-link"
          onClick={handleLinkClick}
        >
          {content}
        </Link>
      );
      break;
    case '/settings/calendar-contacts/$connectionId':
      link = (
        <Link
          to="/settings/calendar-contacts/$connectionId"
          params={item.destination.params}
          className="notifications-item-link"
          onClick={handleLinkClick}
        >
          {content}
        </Link>
      );
      break;
    case '/settings/storage':
      link = (
        <Link to="/settings/storage" className="notifications-item-link" onClick={handleLinkClick}>
          {content}
        </Link>
      );
      break;
    case '/admin/general':
      link = (
        <Link
          to="/admin/general"
          hash={item.destination.hash}
          className="notifications-item-link"
          onClick={handleLinkClick}
        >
          {content}
        </Link>
      );
      break;
    case '/admin/storage':
      link = (
        <Link to="/admin/storage" className="notifications-item-link" onClick={handleLinkClick}>
          {content}
        </Link>
      );
      break;
    case '/admin/system':
      link = (
        <Link to="/admin/system" className="notifications-item-link" onClick={handleLinkClick}>
          {content}
        </Link>
      );
      break;
  }

  return (
    <li className="notifications-item" data-tone={item.tone} data-testid={item.testID}>
      {link}
      {isNotificationDismissible(item) && (
        <button
          type="button"
          className="notifications-item-dismiss"
          aria-label={`Dismiss ${item.title}`}
          title="Dismiss"
          onClick={() => onDismiss(item)}
        >
          <X size={14} strokeWidth={1.75} aria-hidden="true" />
        </button>
      )}
    </li>
  );
}

export function HeaderNotifications({ user }: HeaderSlotProps) {
  const [open, setOpen] = useState(false);
  const isPhone = useIsPhone();
  const { groups, count, dismissibleCount, dismissedCount, tone, dismiss, dismissAll, restoreDismissed } = useWorkspaceNotifications(
    user.id,
    user.is_admin,
  );

  return (
    <Popover
      label="Notifications"
      side="bottom"
      align="end"
      open={open}
      onOpenChange={setOpen}
      className="notifications-popover"
      testID="notifications-popover"
      popupProps={shellNavigationProps}
      trigger={<BellTrigger count={count} tone={tone} popoverOpen={open} />}
    >
      {(close) => (
        <>
          <div className="notifications-header">
            <h2 className="notifications-title">Notifications</h2>
            <div className="notifications-header-actions">
              {dismissibleCount > 0 && (
                <button type="button" className="notifications-clear" onClick={dismissAll}>
                  Dismiss all
                </button>
              )}
              {isPhone && (
                <button type="button" className="icon-button" aria-label="Close notifications" onClick={close}>
                  <X size={17} aria-hidden="true" />
                </button>
              )}
            </div>
          </div>
          <div className="notifications-body">
            {groups.length === 0 ? (
              <div className="notifications-empty" data-testid="notifications-empty">
                <Bell size={20} strokeWidth={1.5} aria-hidden="true" />
                <strong>All caught up</strong>
                <p>No active notifications.</p>
              </div>
            ) : (
              groups.map((group) => (
                <section
                  key={group.id}
                  className="notifications-group"
                  aria-label={group.label}
                  data-testid={`notifications-group-${group.id}`}
                >
                  <h3 className="notifications-group-heading">{group.label}</h3>
                  <ul className="notifications-list">
                    {group.items.map((item) => (
                      <NotificationRow
                        key={item.id}
                        item={item}
                        onNavigate={(clicked) => {
                          if (clicked.calendarReminderKey || clicked.taskReminderKey) dismiss(clicked);
                          close();
                        }}
                        onDismiss={dismiss}
                      />
                    ))}
                  </ul>
                </section>
              ))
            )}
          </div>
          {dismissedCount > 0 && (
            <div className="notifications-footer">
              <button type="button" className="notifications-clear" onClick={restoreDismissed}>
                Show dismissed ({dismissedCount})
              </button>
            </div>
          )}
        </>
      )}
    </Popover>
  );
}
