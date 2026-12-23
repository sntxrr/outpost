import { ArrowLeft, Calendar as CalendarIcon, ChevronDown, ChevronRight, Repeat, RotateCcw, Trash2 } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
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
  calendar_trash_id?: string;
  trash_kind?: 'event' | 'occurrence' | 'following';
  parent_event_id?: string;
  recurrence_id?: string;
  summary: string;
  starts_at: string;
  ends_at?: string;
  all_day?: boolean;
  recurring?: boolean;
  location?: string;
  description?: string;
  deleted_at: string;
}

export interface TrashedCalendarCollectionSummary {
  id: string;
  name: string;
  slug: string;
  color: string;
  hidden: boolean;
  dav_exposed: boolean;
  event_count: number;
  deleted_at: string;
}

export interface TrashedCalendarCollectionDetail extends TrashedCalendarCollectionSummary {
  events: TrashedCalendarEventItem[];
}

export interface CalendarTrashViewProps {
  items: readonly TrashedCalendarEventItem[];
  calendars?: readonly TrashedCalendarCollectionSummary[];
  hasMoreEvents?: boolean;
  hasMoreCalendars?: boolean;
  initialExpandedCalendar?: { id: string; seq: number } | null;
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
  onRestoreCalendar?: (item: TrashedCalendarCollectionSummary) => void;
  onPermanentDeleteCalendar?: (item: TrashedCalendarCollectionSummary) => Promise<void>;
  onLoadCalendarDetail?: (id: string) => Promise<TrashedCalendarCollectionDetail>;
  onEmptyTrash: () => Promise<void>;
}

type ConfirmAction =
  | { kind: 'item'; item: TrashedCalendarEventItem }
  | { kind: 'calendar'; calendar: TrashedCalendarCollectionSummary }
  | { kind: 'all' };

type MergedTrashEntry =
  | { kind: 'calendar'; deletedAt: string; id: string; calendar: TrashedCalendarCollectionSummary }
  | { kind: 'event'; deletedAt: string; id: string; item: TrashedCalendarEventItem };

function eventCountLabel(count: number): string {
  return count === 1 ? '1 event' : `${count} events`;
}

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
  calendars = [],
  hasMoreEvents = false,
  hasMoreCalendars = false,
  initialExpandedCalendar = null,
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
  onRestoreCalendar,
  onPermanentDeleteCalendar,
  onLoadCalendarDetail,
  onEmptyTrash,
}: CalendarTrashViewProps) {
  const [confirmAction, setConfirmAction] = useState<ConfirmAction | null>(null);
  const [expandedCalendarID, setExpandedCalendarID] = useState<string>(initialExpandedCalendar?.id ?? '');
  const [bundleDetails, setBundleDetails] = useState<Record<string, TrashedCalendarCollectionDetail>>({});
  const [loadingBundleID, setLoadingBundleID] = useState<string>('');
  const [bundleErrorByID, setBundleErrorByID] = useState<Record<string, string>>({});

  useEffect(() => {
    if (initialExpandedCalendar?.id) {
      setExpandedCalendarID(initialExpandedCalendar.id);
    }
  }, [initialExpandedCalendar?.id, initialExpandedCalendar?.seq]);

  useEffect(() => {
    if (!expandedCalendarID) return;
    if (calendars.some((c) => c.id === expandedCalendarID)) return;
    if (hasMoreCalendars && !list.isFetching && !list.isFetchingNextPage && !list.isFetchNextPageError) {
      void list.fetchNextPage();
    }
  }, [expandedCalendarID, calendars, hasMoreCalendars, list]);

  useEffect(() => {
    if (!expandedCalendarID || !onLoadCalendarDetail) return;
    if (!calendars.some((c) => c.id === expandedCalendarID)) return;
    if (bundleDetails[expandedCalendarID]) return;
    let cancelled = false;
    setLoadingBundleID(expandedCalendarID);
    setBundleErrorByID((prev) => {
      if (!(expandedCalendarID in prev)) return prev;
      const next = { ...prev };
      delete next[expandedCalendarID];
      return next;
    });
    void onLoadCalendarDetail(expandedCalendarID)
      .then((detail) => {
        if (cancelled) return;
        setBundleDetails((prev) => ({ ...prev, [detail.id]: detail }));
      })
      .catch((err) => {
        if (cancelled) return;
        setBundleErrorByID((prev) => ({
          ...prev,
          [expandedCalendarID]: err instanceof Error ? err.message : 'Could not load calendar events.',
        }));
      })
      .finally(() => {
        if (!cancelled) {
          setLoadingBundleID((cur) => (cur === expandedCalendarID ? '' : cur));
        }
      });
    return () => { cancelled = true; };
  }, [expandedCalendarID, onLoadCalendarDetail, calendars, bundleDetails]);

  const entries = useMemo<MergedTrashEntry[]>(() => {
    const combined: MergedTrashEntry[] = [
      ...calendars.map((calendar): MergedTrashEntry => ({
        kind: 'calendar',
        deletedAt: calendar.deleted_at,
        id: calendar.id,
        calendar,
      })),
      ...items.map((item): MergedTrashEntry => ({
        kind: 'event',
        deletedAt: item.deleted_at,
        id: item.id,
        item,
      })),
    ];
    combined.sort((a, b) => {
      if (a.deletedAt !== b.deletedAt) return a.deletedAt > b.deletedAt ? -1 : 1;
      if (a.kind !== b.kind) return a.kind === 'calendar' ? -1 : 1;
      return a.id > b.id ? -1 : a.id < b.id ? 1 : 0;
    });
    const watermarks: string[] = [];
    if (hasMoreEvents && items.length > 0) watermarks.push(items[items.length - 1]!.deleted_at);
    if (hasMoreCalendars && calendars.length > 0) watermarks.push(calendars[calendars.length - 1]!.deleted_at);
    if (watermarks.length === 0) return combined;
    watermarks.sort();
    const cutoff = watermarks[watermarks.length - 1]!;
    return combined.filter((entry) => entry.deletedAt >= cutoff);
  }, [calendars, items, hasMoreEvents, hasMoreCalendars]);

  const busy = pendingRestore || pendingPermanentDelete || pendingEmptyTrash;
  const isEmpty = !loading && !error && entries.length === 0 && !list.hasNextPage && !list.isFetchNextPageError;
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
            Deleted events and calendars stay here for {retentionDays} days before being permanently removed.
          </p>
        </div>
      ) : (
        <>
          <ul className="calendar-trash-list" data-testid="calendar-trash-list">
            {entries.map((entry) => {
              if (entry.kind === 'calendar') {
                const { calendar: cal } = entry;
                const deletedLabel = formatDeletedDate(cal.deleted_at, timezone);
                const expanded = expandedCalendarID === cal.id;
                const detail = bundleDetails[cal.id];
                const isLoadingBundle = loadingBundleID === cal.id;
                const bundleErr = bundleErrorByID[cal.id];

                return (
                  <li
                    key={`cal:${cal.id}`}
                    className="calendar-trash-row calendar-trash-row--bundle"
                    data-calendar-trash-id={cal.id}
                    data-testid={`calendar-trash-calendar-row-${cal.id}`}
                  >
                    <div className="calendar-trash-bundle-top">
                      <div className="calendar-trash-row-main">
                        <div className="calendar-trash-row-title-line">
                          <span
                            className="calendar-swatch"
                            style={calendarColor(cal.color)}
                            aria-hidden="true"
                          />
                          <CalendarIcon size={14} strokeWidth={1.75} aria-hidden="true" className="calendar-trash-bundle-icon" />
                          <span className="calendar-trash-row-title">{cal.name}</span>
                          <span className="calendar-trash-badge">Calendar</span>
                        </div>
                        <div className="calendar-trash-row-meta">
                          <span>{eventCountLabel(cal.event_count)}</span>
                          {deletedLabel && <span>Deleted {deletedLabel}</span>}
                          <span>Restores calendar and events together.</span>
                        </div>
                        {cal.event_count > 0 && onLoadCalendarDetail && (
                          <button
                            type="button"
                            className="calendar-trash-bundle-toggle"
                            data-testid={`calendar-trash-calendar-toggle-${cal.id}`}
                            aria-expanded={expanded}
                            onClick={() => setExpandedCalendarID((cur) => (cur === cal.id ? '' : cal.id))}
                          >
                            {expanded
                              ? <ChevronDown size={13} aria-hidden="true" />
                              : <ChevronRight size={13} aria-hidden="true" />}
                            <span>{expanded ? 'Hide events' : `Show ${eventCountLabel(cal.event_count)}`}</span>
                          </button>
                        )}
                      </div>
                      <div className="calendar-trash-actions">
                        <button
                          type="button"
                          className="secondary-button calendar-trash-action"
                          aria-label={`Restore ${cal.name}`}
                          data-testid={`calendar-trash-restore-calendar-${cal.id}`}
                          disabled={busy || !onRestoreCalendar}
                          onClick={() => onRestoreCalendar?.(cal)}
                        >
                          <RotateCcw size={13} aria-hidden="true" />
                          <span>Restore calendar</span>
                        </button>
                        <button
                          type="button"
                          className="secondary-button calendar-trash-action"
                          data-tone="danger"
                          aria-label={`Delete ${cal.name} permanently`}
                          data-testid={`calendar-trash-delete-calendar-${cal.id}`}
                          disabled={busy || !onPermanentDeleteCalendar}
                          onClick={() => setConfirmAction({ kind: 'calendar', calendar: cal })}
                        >
                          <span>Delete permanently</span>
                        </button>
                      </div>
                    </div>

                    {expanded && (
                      <div
                        className="calendar-trash-bundle-events"
                        data-testid={`calendar-trash-calendar-events-${cal.id}`}
                      >
                        {isLoadingBundle ? (
                          <p className="calendar-trash-note" role="status">Loading events…</p>
                        ) : bundleErr ? (
                          <p className="calendar-trash-note" role="alert">{bundleErr}</p>
                        ) : detail && detail.events.length > 0 ? (
                          <>
                            <ul className="calendar-trash-bundle-events-list">
                              {detail.events.map((ev) => {
                                const evTitle = ev.summary.trim() || '(No title)';
                                const evWhen = formatEventWhen(ev, timezone, format);
                                return (
                                  <li key={ev.id} className="calendar-trash-bundle-event-row">
                                    <span className="calendar-trash-bundle-event-title">{evTitle}</span>
                                    {evWhen && <span className="calendar-trash-bundle-event-when">{evWhen}</span>}
                                  </li>
                                );
                              })}
                            </ul>
                            {detail.event_count > detail.events.length && (
                              <p className="calendar-trash-note">
                                Showing {detail.events.length} of {detail.event_count} events.
                              </p>
                            )}
                          </>
                        ) : (
                          <p className="calendar-trash-note">No events were in this calendar.</p>
                        )}
                      </div>
                    )}
                  </li>
                );
              }

              const { item } = entry;
              const title = item.summary.trim() || '(No title)';
              const when = formatEventWhen(item, timezone, format);
              const deletedLabel = formatDeletedDate(item.deleted_at, timezone);
              const calendarLabel = item.calendar_name
                ? (item.calendar_id ? item.calendar_name : `Formerly in ${item.calendar_name}`)
                : '';

              return (
                <li
                  key={`evt:${item.id}`}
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
                      {item.trash_kind === 'occurrence' && (
                        <span className="calendar-trash-badge">
                          <span>One occurrence</span>
                        </span>
                      )}
                      {item.trash_kind === 'following' && (
                        <span className="calendar-trash-badge">
                          <span>This &amp; following</span>
                        </span>
                      )}
                    </div>
                    <div className="calendar-trash-row-meta">
                      {when && <span>{when}</span>}
                      {calendarLabel && (
                        <span className="calendar-trash-calendar">
                          <CalendarIcon size={12} aria-hidden="true" />
                          <span>{calendarLabel}</span>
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

          {confirmAction?.kind === 'calendar' && (
            <ConfirmDialog
              title="Delete Calendar permanently?"
              message={`"${confirmAction.calendar.name}" and its ${eventCountLabel(confirmAction.calendar.event_count)} will be removed permanently. This cannot be undone.`}
              confirmLabel="Delete permanently"
              destructive
              pending={pendingPermanentDelete}
              testID="calendar-trash-delete-confirm"
              onConfirm={async () => {
                try {
                  await onPermanentDeleteCalendar?.(confirmAction.calendar);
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
              message={calendars.length > 0
                ? 'Every event and calendar in Calendar Trash will be permanently deleted. This cannot be undone.'
                : 'Every event in Calendar Trash will be permanently deleted. This cannot be undone.'}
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
