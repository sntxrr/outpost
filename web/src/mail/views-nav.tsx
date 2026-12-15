import { Link } from '@tanstack/react-router';
import { ChevronDown, ChevronRight, Settings } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { isMailRowsDrag, type MailDropState, type MailDropVerdict } from './mail-drag';
import type { MailBadgeMode } from './shell-slots';
import {
  mailViewIcon,
  mailViewNavBadge,
  mailViewUnreadCount,
  type MailViewResource,
} from './views-api';

const VIEWS_EXPANDED_STORAGE_PREFIX = 'outpost.mail.viewsExpanded.';

export function mailViewsExpandedStorageKey(userID: string): string {
  return `${VIEWS_EXPANDED_STORAGE_PREFIX}${userID}`;
}

export function readMailViewsExpanded(userID: string): boolean {
  if (typeof window === 'undefined') return true;
  try {
    const raw = window.localStorage.getItem(mailViewsExpandedStorageKey(userID));
    if (raw === 'false') return false;
    if (raw === 'true') return true;
  } catch {
    // Storage may be unavailable in restricted browser contexts.
  }
  return true;
}

export function writeMailViewsExpanded(userID: string, expanded: boolean): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(mailViewsExpandedStorageKey(userID), expanded ? 'true' : 'false');
  } catch {
    // Storage may be unavailable in restricted browser contexts.
  }
}

export interface MailViewsNavDrop {
  dragging: boolean;
  evaluate: (view: MailViewResource) => MailDropVerdict;
  onDrop: (view: MailViewResource) => void;
}

/**
 * Collapsible `Views` App Drawer section rendered directly beneath `All Mail`
 * (and conditional `Outbox`) on both desktop and `<768px` phone Mailboxes.
 * Dynamically renders every enabled Built-in and Rule-backed Mail View from
 * `GET /api/v1/mail/views` with live SSE unread indicators honoring `badge_mode`.
 */
export function MailViewsNav({
  userID,
  views,
  selectedID,
  grouping,
  badgeMode = 'dot',
  onSelect,
  drop,
}: {
  userID: string;
  views: readonly MailViewResource[];
  selectedID: string | null;
  grouping: boolean;
  badgeMode?: MailBadgeMode;
  onSelect: (viewID: string) => void;
  drop?: MailViewsNavDrop;
}) {
  const [expanded, setExpanded] = useState<boolean>(() => readMailViewsExpanded(userID));
  const [dropTarget, setDropTarget] = useState<{ id: string; state: MailDropState } | null>(null);
  const dropDepth = useRef<{ id: string; depth: number }>({ id: '', depth: 0 });
  const dragging = drop?.dragging ?? false;

  useEffect(() => {
    setExpanded(readMailViewsExpanded(userID));
  }, [userID]);

  useEffect(() => {
    if (dragging) return;
    dropDepth.current = { id: '', depth: 0 };
    setDropTarget(null);
  }, [dragging]);

  function toggleExpanded() {
    setExpanded((prev) => {
      const next = !prev;
      writeMailViewsExpanded(userID, next);
      return next;
    });
  }

  return (
    <nav
      className="mail-nav-section mail-views-section"
      aria-label="Mail views"
      data-testid="mail-views-section"
    >
      <div className="mail-views-header">
        <button
          type="button"
          className="mail-views-toggle"
          data-testid="mail-views-toggle"
          aria-expanded={expanded}
          aria-controls={expanded ? 'mail-views-list' : undefined}
          onClick={toggleExpanded}
        >
          {expanded ? (
            <ChevronDown size={13} strokeWidth={1.75} aria-hidden="true" />
          ) : (
            <ChevronRight size={13} strokeWidth={1.75} aria-hidden="true" />
          )}
          <span className="mail-views-heading">Views</span>
        </button>
        <Link
          to="/settings/mail"
          hash="mail-views"
          className="mail-views-settings-link"
          data-testid="mail-views-settings-link"
          aria-label="Mail view settings"
          title="Mail view settings"
        >
          <Settings size={14} strokeWidth={1.75} aria-hidden="true" />
        </Link>
      </div>

      {expanded && (
        views.length === 0 ? (
          <p className="mail-views-empty" id="mail-views-list" data-testid="mail-views-empty">
            All views hidden
          </p>
        ) : (
          <ul className="mail-nav-list" id="mail-views-list" data-testid="mail-views-list">
            {views.map((view) => {
              const Icon = mailViewIcon(view);
              const unread = mailViewUnreadCount(view, grouping);
              const badge = mailViewNavBadge(unread, badgeMode);
              const dropState = dropTarget?.id === view.id ? dropTarget.state : undefined;
              return (
                <li key={view.id}>
                  <button
                    type="button"
                    className="mail-nav-item"
                    data-mail-view={view.id}
                    data-mail-view-kind={view.kind}
                    data-drop={dropState}
                    aria-current={selectedID === view.id ? 'page' : undefined}
                    onClick={() => onSelect(view.id)}
                    onDragEnter={(e) => {
                      if (!drop || !isMailRowsDrag(e)) return;
                      const verdict = drop.evaluate(view);
                      if (verdict.status === 'noop') return;
                      e.preventDefault();
                      const d = dropDepth.current;
                      dropDepth.current = { id: view.id, depth: d.id === view.id ? d.depth + 1 : 1 };
                      const state: MailDropState = verdict.status === 'valid' ? 'true' : 'invalid';
                      setDropTarget((cur) => (cur?.id === view.id && cur.state === state ? cur : { id: view.id, state }));
                    }}
                    onDragOver={(e) => {
                      if (!drop || !isMailRowsDrag(e)) return;
                      const verdict = drop.evaluate(view);
                      if (verdict.status === 'noop') {
                        setDropTarget((cur) => (cur?.id === view.id ? null : cur));
                        e.dataTransfer.dropEffect = 'none';
                        return;
                      }
                      e.preventDefault();
                      // Keep dropEffect non-'none' on invalid targets so Chromium still fires
                      // onDrop to display the refusal explanation toast (matches folder-tree.tsx).
                      e.dataTransfer.dropEffect = 'copy';
                      const state: MailDropState = verdict.status === 'valid' ? 'true' : 'invalid';
                      setDropTarget((cur) => (cur?.id === view.id && cur.state === state ? cur : { id: view.id, state }));
                    }}
                    onDragLeave={(e) => {
                      if (e.relatedTarget instanceof Node && e.currentTarget.contains(e.relatedTarget)) return;
                      const d = dropDepth.current;
                      if (d.id === view.id && d.depth > 1) {
                        d.depth -= 1;
                        return;
                      }
                      if (d.id === view.id) dropDepth.current = { id: '', depth: 0 };
                      setDropTarget((cur) => (cur?.id === view.id ? null : cur));
                    }}
                    onDrop={(e) => {
                      dropDepth.current = { id: '', depth: 0 };
                      setDropTarget(null);
                      if (!drop || !isMailRowsDrag(e)) return;
                      const verdict = drop.evaluate(view);
                      if (verdict.status === 'noop') return;
                      e.preventDefault();
                      drop.onDrop(view);
                    }}
                  >
                    <Icon size={16} strokeWidth={1.5} aria-hidden="true" />
                    <span className="mail-nav-label">{view.name}</span>
                    {badge.kind === 'dot' ? (
                      <>
                        <span
                          className="mail-nav-dot"
                          data-testid={`mail-view-badge-dot-${view.id}`}
                          aria-hidden="true"
                        />
                        <span className="sr-only">{badge.ariaLabel}</span>
                      </>
                    ) : badge.kind === 'count' ? (
                      <span
                        className="mail-nav-count"
                        data-testid={`mail-view-badge-count-${view.id}`}
                        aria-label={badge.ariaLabel}
                      >
                        {badge.text}
                      </span>
                    ) : null}
                  </button>
                </li>
              );
            })}
          </ul>
        )
      )}
    </nav>
  );
}
