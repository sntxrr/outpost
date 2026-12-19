import { useQueries } from '@tanstack/react-query';
import { Check, Minus, X } from 'lucide-react';
import { useEffect, useId, useMemo, useState, type KeyboardEvent } from 'react';
import { apiClient } from '../api/client';
import { requireData } from '../api/result';
import { IconButton } from '../components/ui/icon-button';
import { mailConversationKey, mailMessageKey } from './api';
import { rowNoun, type ListRow } from './mail-list-rows';
import { PHONE_OVERLAY_CLASSES, usePhoneNativeDialog } from '../components/ui/use-phone-native-dialog';
import {
  isMailViewOverrideTarget,
  mailViewIcon,
  type MailViewOverrideAction,
  type MailViewResource,
} from './views-api';
import './folder-manage.css';
import './views-picker.css';

export type MailViewMembershipState = 'all' | 'some' | 'none' | 'loading' | 'unknown';

export type MailViewMembershipSample =
  | { status: 'ready'; views: readonly string[] }
  | { status: 'loading' }
  | { status: 'error' };

const MAX_MEMBERSHIP_FETCH = 50;

export function resolveMembershipStates(
  views: readonly Pick<MailViewResource, 'id'>[],
  samples: readonly MailViewMembershipSample[],
  options?: { totalRows?: number; activeMailViewID?: string },
): Map<string, MailViewMembershipState> {
  const result = new Map<string, MailViewMembershipState>();
  const activeMailViewID = options?.activeMailViewID;
  const totalRows = options?.totalRows ?? samples.length;
  const anyLoading = samples.some((sample) => sample.status === 'loading');
  const anyError = samples.some((sample) => sample.status === 'error');
  const truncated = totalRows > samples.length;
  const readyLists = samples
    .filter((sample): sample is { status: 'ready'; views: readonly string[] } => sample.status === 'ready')
    .map((sample) => sample.views);

  for (const view of views) {
    if (activeMailViewID && view.id === activeMailViewID) {
      result.set(view.id, 'all');
      continue;
    }
    if (anyLoading) {
      result.set(view.id, 'loading');
      continue;
    }
    if (readyLists.length === 0) {
      result.set(view.id, anyError || totalRows > 0 ? 'unknown' : 'none');
      continue;
    }
    let count = 0;
    for (const list of readyLists) {
      if (list.includes(view.id)) count += 1;
    }
    if (count > 0 && count < readyLists.length) {
      result.set(view.id, 'some');
    } else if (truncated || anyError) {
      result.set(view.id, 'unknown');
    } else if (count === readyLists.length) {
      result.set(view.id, 'all');
    } else {
      result.set(view.id, 'none');
    }
  }
  return result;
}

function useModal(onClose: () => void) {
  const modal = usePhoneNativeDialog({ open: true, onClose, dirty: false, desktopLightDismiss: true });
  useEffect(() => {
    const dialog = modal.dialogRef.current;
    if (dialog && !dialog.open) dialog.showModal();
  }, [modal.dialogRef]);
  return modal;
}

/**
 * Keyboard-friendly Mail Views picker (`l` shortcut, right-click menu, bulk bar,
 * and reading-pane `⋯` overflow). Dynamically renders enabled override-capable
 * Built-in and Rule-backed Mail Views from `/api/v1/mail/views` (excluding VIP).
 */
export function MailViewsPickerDialog({
  userID,
  views,
  rows,
  activeMailViewID,
  includeTrash = false,
  onApply,
  onClose,
}: {
  userID: string;
  views: readonly MailViewResource[];
  rows: readonly ListRow[];
  activeMailViewID?: string;
  includeTrash?: boolean;
  onApply: (view: Pick<MailViewResource, 'id' | 'name'>, action: MailViewOverrideAction) => void;
  onClose: () => void;
}) {
  const modal = useModal(onClose);
  const titleID = useId();
  const listID = useId();
  const [query, setQuery] = useState('');
  const [activeIndex, setActiveIndex] = useState(0);

  const overrideViews = useMemo(
    () => views.filter((view) => isMailViewOverrideTarget(view)),
    [views],
  );

  const inspectedRows = useMemo(
    () => rows.slice(0, MAX_MEMBERSHIP_FETCH),
    [rows],
  );

  const membershipQueries = useQueries({
    queries: inspectedRows.map((row) =>
      row.id.startsWith('thr_')
        ? {
            queryKey: mailConversationKey(userID, row.id, includeTrash),
            queryFn: async ({ signal }: { signal: AbortSignal }) =>
              requireData(
                await apiClient.GET('/api/v1/mail/conversations/{id}', {
                  signal,
                  params: {
                    path: { id: row.id },
                    query: includeTrash ? { include_trash: true } : undefined,
                  },
                }),
              ),
          }
        : {
            queryKey: mailMessageKey(userID, row.messageID),
            queryFn: async ({ signal }: { signal: AbortSignal }) =>
              requireData(
                await apiClient.GET('/api/v1/mail/messages/{id}', {
                  signal,
                  params: { path: { id: row.messageID } },
                }),
              ),
          },
    ),
  });

  const membershipByView = useMemo(() => {
    const samples: MailViewMembershipSample[] = membershipQueries.map((q) => {
      const data = q.data as { views?: string[] | null } | undefined;
      if (data) return { status: 'ready', views: data.views ?? [] };
      if (q.isError) return { status: 'error' };
      return { status: 'loading' };
    });
    return resolveMembershipStates(overrideViews, samples, {
      totalRows: rows.length,
      activeMailViewID,
    });
  }, [membershipQueries, overrideViews, rows.length, activeMailViewID]);

  const filteredViews = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return overrideViews;
    return overrideViews.filter(
      (view) => view.name.toLowerCase().includes(q) || view.id.toLowerCase().includes(q),
    );
  }, [overrideViews, query]);

  const clampedIndex =
    filteredViews.length === 0 ? 0 : Math.min(activeIndex, filteredViews.length - 1);
  const activeView = filteredViews[clampedIndex];

  useEffect(() => {
    if (!activeView) return;
    document.getElementById(`${listID}-${activeView.id}`)?.scrollIntoView({ block: 'nearest' });
  }, [activeView, listID]);

  function applyExplicit(view: MailViewResource, action: MailViewOverrideAction) {
    modal.closeDialog();
    onApply(view, action);
  }

  function choose(view: MailViewResource) {
    const state = membershipByView.get(view.id) ?? 'loading';
    if (state === 'loading' || state === 'unknown') return;
    const action: MailViewOverrideAction = state === 'all' ? 'manual_remove' : 'manual_add';
    applyExplicit(view, action);
  }

  function onKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      if (filteredViews.length > 0) {
        setActiveIndex(Math.min(clampedIndex + 1, filteredViews.length - 1));
      }
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      if (filteredViews.length > 0) {
        setActiveIndex(Math.max(clampedIndex - 1, 0));
      }
    } else if (event.key === 'Enter') {
      event.preventDefault();
      if (activeView) choose(activeView);
    }
  }

  const noun = rowNoun(rows);
  const heading =
    rows.length === 1
      ? 'Mail views'
      : `Mail views (${rows.length} ${noun}s)`;

  return (
    <dialog
      {...modal.dialogProps}
      className={`mail-folder-dialog mail-views-picker ${PHONE_OVERLAY_CLASSES.sheet}`}
      aria-labelledby={titleID}
      data-testid="mail-views-picker"
    >
      <div className={PHONE_OVERLAY_CLASSES.handle} aria-hidden="true" data-testid="mail-views-picker-handle" />
      <div className="mail-views-picker-head">
        <h1 id={titleID}>{heading}</h1>
        <IconButton icon={X} label="Close" onClick={modal.closeDialog} />
      </div>
      <div className="mail-views-picker-search">
        <input
          type="text"
          className="mail-move-picker-input"
          role="combobox"
          aria-expanded="true"
          aria-controls={listID}
          aria-activedescendant={activeView ? `${listID}-${activeView.id}` : undefined}
          aria-label="Filter mail views"
          placeholder="Filter views…"
          data-dirty-ignore=""
          autoFocus
          value={query}
          onChange={(e) => {
            setQuery(e.target.value);
            setActiveIndex(0);
          }}
          onKeyDown={onKeyDown}
        />
      </div>
      {filteredViews.length === 0 ? (
        <p className="mail-views-picker-empty">
          {overrideViews.length === 0
            ? 'No Mail Views accept manual overrides right now.'
            : 'No views match that filter.'}
        </p>
      ) : (
        <div className="mail-move-picker-list mail-views-picker-list">
          <ul id={listID} role="listbox" aria-label="Mail views">
            {filteredViews.map((view, index) => {
              const Icon = mailViewIcon(view);
              const state = membershipByView.get(view.id) ?? 'loading';
              const checked = state === 'all';
              const mixed = state === 'some';
              const loading = state === 'loading';
              const unknown = state === 'unknown';
              const actionLabel = loading ? 'Checking…' : checked ? 'Remove' : 'Add';
              return (
                <li
                  key={view.id}
                  id={`${listID}-${view.id}`}
                  role="option"
                  aria-selected={index === clampedIndex}
                  aria-disabled={loading ? 'true' : undefined}
                  data-mail-view-option={view.id}
                  data-member-state={state}
                  onMouseMove={() => setActiveIndex(index)}
                  onClick={() => choose(view)}
                >
                  <span className="mail-views-picker-check" aria-hidden="true">
                    {checked ? (
                      <Check size={14} strokeWidth={2} />
                    ) : mixed ? (
                      <Minus size={14} strokeWidth={2} />
                    ) : null}
                  </span>
                  <Icon size={15} strokeWidth={1.5} aria-hidden="true" />
                  <span className="mail-move-picker-name">{view.name}</span>
                  {unknown ? (
                    <span className="mail-views-picker-unknown-actions">
                      <button
                        type="button"
                        className="mail-views-picker-inline-btn"
                        onClick={(e) => {
                          e.stopPropagation();
                          applyExplicit(view, 'manual_add');
                        }}
                      >
                        Add
                      </button>
                      <button
                        type="button"
                        className="mail-views-picker-inline-btn"
                        onClick={(e) => {
                          e.stopPropagation();
                          applyExplicit(view, 'manual_remove');
                        }}
                      >
                        Remove
                      </button>
                    </span>
                  ) : (
                    <span className="mail-views-picker-action">{actionLabel}</span>
                  )}
                </li>
              );
            })}
          </ul>
        </div>
      )}
    </dialog>
  );
}
