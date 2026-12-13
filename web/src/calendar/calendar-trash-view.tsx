import { ArrowLeft, Calendar as CalendarIcon, Repeat, RotateCcw, Trash2 } from 'lucide-react';
import { useState } from 'react';
import { ConfirmDialog } from '../components/ui/confirm-dialog';
import { ListEnd, type PagedList } from '../components/ui/list-end';
import { isTextEntryTarget } from '../shortcuts/use-shortcuts';
import { createCalendarClock, formatDate, formatMinutes, wallMinutes, type TimeFormat } from './dates';
import { calendarColor } from './schedule';

export const CALENDAR_TRASH_ESCAPE_OVERLAY_SELECTOR = [
  '.dialog[data-open]',
  'dialog[open]:not(.compose-sheet)',
  '[role="dialog"]:not(.compose-sheet)',
  '[role="alertdialog"]',
  '[role="menu"]',
  '.menu-popup',
  '.popover',
  '[popover="auto"]:popover-open',
  '.compose-sheet[data-view="expanded"]:popover-open',
  '[data-pillar-switcher]',
  '#shortcut-guide',
  '[data-testid="header-search"][data-open="true"]',
  '[data-testid="header-search"][data-phone-open="true"]',
  '.header-search-popup',
  '#calendar-search-results',
].join(', ');

export interface CalendarTrashEscapeState {
  inTrash: boolean;
  shortcutCardOpen: boolean;
  hasLocalOverlay: boolean;
}

export function shouldExitCalendarTrashOnEscape(
  event: Pick<KeyboardEvent, 'key' | 'defaultPrevented' | 'isComposing' | 'altKey' | 'ctrlKey' | 'metaKey' | 'target'> & {
    composedPath?: () => EventTarget[];
  },
  state: CalendarTrashEscapeState,
  doc: Pick<Document, 'querySelector' | 'activeElement'> = document,
): boolean {
  if (!state.inTrash || state.shortcutCardOpen || state.hasLocalOverlay) return false;
  if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing) return false;
  if (event.altKey || event.ctrlKey || event.metaKey) return false;
  const target = event.composedPath?.()[0] ?? event.target ?? undefined;
  if (isTextEntryTarget(target) || isTextEntryTarget(doc.activeElement ?? undefined)) return false;
  if (doc.querySelector(CALENDAR_TRASH_ESCAPE_OVERLAY_SELECTOR)) return false;
  return true;
}

export interface TrashedCalendarEventItem {
  id: string;
  calendar_id: string;
  calendar_name: string;
  calendar_color: string;
  summary: string;
  starts_at: string;
  ends_at?: string;
  all_day?: boolean;
  recurring?: boolean;
  location?: string;
  description?: string;
  deleted_at: string;
}

export interface CalendarTrashViewProps {
  items: readonly TrashedCalendarEventItem[];
  retentionDays: number;
  timezone: string;
  format: TimeFormat;
  loading: boolean;
  error: Error | null;
  list: PagedList;
  pageCount: number;
  pendingRestore: boolean;
  pendingPermanentDelete: boolean;
  pendingEmptyTrash: boolean;
  onBack: () => void;
  onRetry: () => void;
  onRestore: (item: TrashedCalendarEventItem) => void;
  onPermanentDelete: (item: TrashedCalendarEventItem) => Promise<void>;
  onEmptyTrash: () => Promise<void>;
}

type ConfirmAction =
  | { kind: 'item'; item: TrashedCalendarEventItem }
  | { kind: 'all' };

function formatDeletedDate(iso: string, timeZone: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  try {
    return new Intl.DateTimeFormat(undefined, {
      month: 'short',
      day: 'numeric',
      year: 'numeric',
      timeZone,
    }).format(date);
  } catch {
    return iso.slice(0, 10);
  }
}

function toWallClock(value: string, wallClock: (instant: Date) => string): string | null {
  if (!value) return null;
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?$/.test(value)) {
    return value.length === 16 ? `${value}:00` : value;
  }
  const instant = new Date(value);
  if (Number.isNaN(instant.getTime())) return null;
  return wallClock(instant);
}

function formatEventWhen(item: TrashedCalendarEventItem, timeZone: string, format: TimeFormat): string {
  if (!item.starts_at) return '';
  if ((item.all_day || /^\d{4}-\d{2}-\d{2}$/.test(item.starts_at)) && /^\d{4}-\d{2}-\d{2}/.test(item.starts_at)) {
    const startDay = item.starts_at.slice(0, 10);
    return `${formatDate(startDay, { month: 'short', day: 'numeric', year: 'numeric' })} · All day`;
  }
  try {
    const { wallClock } = createCalendarClock(timeZone);
    const startWall = toWallClock(item.starts_at, wallClock);
    if (!startWall) return item.starts_at;
    const datePart = formatDate(startWall.slice(0, 10), {
      weekday: 'short',
      month: 'short',
      day: 'numeric',
      year: 'numeric',
    });
    const startTime = formatMinutes(wallMinutes(startWall), format);
    if (item.ends_at) {
      const endWall = toWallClock(item.ends_at, wallClock);
      if (endWall) {
        const endTime = formatMinutes(wallMinutes(endWall), format);
        return `${datePart} · ${startTime} – ${endTime}`;
      }
    }
    return `${datePart} · ${startTime}`;
  } catch {
    return item.starts_at;
  }
}

export function CalendarTrashView({
  items,
  retentionDays,
  timezone,
  format,
  loading,
  error,
  list,
  pageCount,
  pendingRestore,
  pendingPermanentDelete,
  pendingEmptyTrash,
  onBack,
  onRetry,
  onRestore,
  onPermanentDelete,
  onEmptyTrash,
}: CalendarTrashViewProps) {
  const [confirmAction, setConfirmAction] = useState<ConfirmAction | null>(null);
  const busy = pendingRestore || pendingPermanentDelete || pendingEmptyTrash;
  const isEmpty = !loading && !error && items.length === 0 && !list.hasNextPage && !list.isFetchNextPageError;
  const showList = !loading && !error && !isEmpty;

  return (
    <div className="calendar-trash" data-testid="calendar-trash">
      <div className="calendar-trash-header">
        <div className="calendar-trash-header-actions">
          <button
            type="button"
            className="secondary-button calendar-trash-back-btn"
            data-testid="calendar-trash-back"
            onClick={onBack}
          >
            <ArrowLeft size={14} strokeWidth={1.75} aria-hidden="true" />
            <span>Back to Calendar</span>
          </button>
          {showList && (
            <button
              type="button"
              className="secondary-button calendar-empty-trash-btn"
              data-tone="danger"
              data-testid="calendar-empty-trash"
              disabled={busy}
              onClick={() => setConfirmAction({ kind: 'all' })}
            >
              <Trash2 size={14} aria-hidden="true" />
              <span>Empty Trash</span>
            </button>
          )}
        </div>
        {showList && (
          <p className="calendar-trash-note">
            Items in Trash are permanently deleted after {retentionDays} days.
          </p>
        )}
      </div>

      {loading ? (
        <p className="calendar-trash-empty" role="status">Loading Trash…</p>
      ) : error ? (
        <div className="calendar-trash-empty" role="alert">
          <p>Could not load Trash.</p>
          <button type="button" className="secondary-button" onClick={onRetry}>
            Try again
          </button>
        </div>
      ) : isEmpty ? (
        <div className="calendar-trash-empty" data-testid="calendar-trash-empty">
          <Trash2 size={28} strokeWidth={1.5} aria-hidden="true" />
          <p>Trash is empty.</p>
          <p className="calendar-trash-note">
            Deleted events stay here for {retentionDays} days before being permanently removed.
          </p>
        </div>
      ) : (
        <>
          <ul className="calendar-trash-list" data-testid="calendar-trash-list">
            {items.map((item) => {
              const title = item.summary.trim() || '(No title)';
              const when = formatEventWhen(item, timezone, format);
              const deletedLabel = formatDeletedDate(item.deleted_at, timezone);
              return (
                <li
                  key={item.id}
                  className="calendar-trash-row"
                  data-event-id={item.id}
                  data-testid={`calendar-trash-row-${item.id}`}
                >
                  <div className="calendar-trash-row-main">
                    <div className="calendar-trash-row-title-line">
                      <span
                        className="calendar-swatch"
                        style={calendarColor(item.calendar_color)}
                        aria-hidden="true"
                      />
                      <span className="calendar-trash-row-title">{title}</span>
                      {item.recurring && (
                        <span className="calendar-trash-badge">
                          <Repeat size={12} aria-hidden="true" />
                          <span>Recurring</span>
                        </span>
                      )}
                    </div>
                    <div className="calendar-trash-row-meta">
                      {when && <span>{when}</span>}
                      {item.calendar_name && (
                        <span className="calendar-trash-calendar">
                          <CalendarIcon size={12} aria-hidden="true" />
                          <span>{item.calendar_name}</span>
                        </span>
                      )}
                      {item.location && <span>{item.location}</span>}
                      {deletedLabel && <span>Deleted {deletedLabel}</span>}
                    </div>
                  </div>
                  <div className="calendar-trash-actions">
                    <button
                      type="button"
                      className="secondary-button calendar-trash-action"
                      aria-label={`Restore ${title}`}
                      data-testid={`calendar-trash-restore-${item.id}`}
                      disabled={busy}
                      onClick={() => onRestore(item)}
                    >
                      <RotateCcw size={13} aria-hidden="true" />
                      <span>Restore</span>
                    </button>
                    <button
                      type="button"
                      className="secondary-button calendar-trash-action"
                      data-tone="danger"
                      aria-label={`Delete ${title} permanently`}
                      data-testid={`calendar-trash-delete-${item.id}`}
                      disabled={busy}
                      onClick={() => setConfirmAction({ kind: 'item', item })}
                    >
                      <span>Delete permanently</span>
                    </button>
                  </div>
                </li>
              );
            })}
          </ul>

          <ListEnd
            list={list}
            loading="Loading more trashed events…"
            error="More trashed events could not be loaded."
            end={pageCount > 1 ? 'No more trashed events' : undefined}
            testID="calendar-trash-list-end"
          />

          {confirmAction?.kind === 'item' && (
            <ConfirmDialog
              title="Delete permanently?"
              message={`"${confirmAction.item.summary.trim() || '(No title)'}" will be removed permanently. This cannot be undone.`}
              confirmLabel="Delete permanently"
              destructive
              pending={pendingPermanentDelete}
              testID="calendar-trash-delete-confirm"
              onConfirm={async () => {
                try {
                  await onPermanentDelete(confirmAction.item);
                  setConfirmAction(null);
                } catch {
                  // Error toast is handled by the caller.
                }
              }}
              close={() => setConfirmAction(null)}
            />
          )}

          {confirmAction?.kind === 'all' && (
            <ConfirmDialog
              title="Empty Calendar Trash?"
              message="Every event in Calendar Trash will be permanently deleted. This cannot be undone."
              confirmLabel="Empty Trash"
              destructive
              pending={pendingEmptyTrash}
              testID="calendar-empty-trash-confirm"
              onConfirm={async () => {
                try {
                  await onEmptyTrash();
                  setConfirmAction(null);
                } catch {
                  // Error toast is handled by the caller.
                }
              }}
              close={() => setConfirmAction(null)}
            />
          )}
        </>
      )}
    </div>
  );
}
