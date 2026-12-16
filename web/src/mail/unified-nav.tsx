import { useEffect, useRef, useState } from 'react';
import { AlarmClock, CalendarClock, Clock, FileText, Inbox, Mail, Send, Star } from 'lucide-react';
import type { MailAccount, MailFolder, MailView } from './api';
import { isMailRowsDrag, type MailDropState, type MailDropVerdict } from './mail-drag';
import type { MailBadgeMode } from './shell-slots';

export type UnifiedNavID = MailView | 'follow_ups' | 'scheduled';

/** The views that list mail from every Mail Account, in sidebar order. */
export const unifiedViews: readonly { id: UnifiedNavID; label: string; icon: typeof Inbox }[] = [
  { id: 'all_inboxes', label: 'All Inboxes', icon: Inbox },
  { id: 'flagged', label: 'Starred', icon: Star },
  { id: 'snoozed', label: 'Snoozed', icon: Clock },
  { id: 'follow_ups', label: 'Follow-ups', icon: AlarmClock },
  { id: 'scheduled', label: 'Scheduled', icon: CalendarClock },
  { id: 'drafts', label: 'Drafts', icon: FileText },
  { id: 'sent', label: 'Sent', icon: Send },
  { id: 'all_mail', label: 'All Mail', icon: Mail },
];

export type FollowUpNavBadge =
  | { kind: 'none' }
  | { kind: 'dot'; ariaLabel: string }
  | { kind: 'count'; text: string; ariaLabel: string };

/**
 * Computes the App Drawer Follow-ups indicator: shown strictly when
 * `dueCount > 0` (never for waiting-only reminders) and honoring Workspace
 * `badge_mode` (`dot`, `count`, or `off`).
 */
export function followUpNavBadge(dueCount: number, badgeMode: MailBadgeMode): FollowUpNavBadge {
  if (dueCount <= 0 || badgeMode === 'off') return { kind: 'none' };
  const ariaLabel = `${dueCount} due`;
  if (badgeMode === 'dot') return { kind: 'dot', ariaLabel };
  return { kind: 'count', text: dueCount > 99 ? '99+' : String(dueCount), ariaLabel };
}

export function unifiedViewLabel(view: UnifiedNavID): string {
  return unifiedViews.find((v) => v.id === view)?.label ?? 'Mail';
}

/** Unread mail in the Inbox of every account that is part of All Inboxes. */
export function allInboxesUnread(accounts: MailAccount[], folders: MailFolder[]): number {
  const included = new Set(accounts.filter((a) => a.include_in_all_inboxes).map((a) => a.id));
  return folders
    .filter((f) => f.role === 'inbox' && included.has(f.account_id))
    .reduce((sum, f) => sum + f.unread_count, 0);
}

/** What the mail list shows: a unified view, Follow-ups, Scheduled, a Mail View, or one account's folder. */
export type MailSelection =
  | { kind: 'unified'; id: MailView }
  | { kind: 'follow_ups' }
  | { kind: 'scheduled' }
  | { kind: 'mail_view'; id: string }
  | { kind: 'folder'; id: string };

export interface SavedMailView {
  selection: MailSelection | null;
  selectedMessageID: string | null;
  outboxOpen: boolean;
}

// Preserves the active folder/view and open message per browser history entry so
// navigating to Mail settings and hitting Back returns to the exact same view.
const savedMailViews = new Map<string, SavedMailView>();
// Preserves a view the User explicitly picked during this SPA session so
// returning to Mail from another pillar (e.g. Mail -> Drive -> Mail) comes back
// to that view, while fresh arrivals use the configured startup inbox.
const sessionMailSelections = new Map<string, MailSelection>();

export function getSavedMailView(key: string): SavedMailView | undefined {
  return savedMailViews.get(key);
}

export function rememberMailView(key: string, view: SavedMailView) {
  savedMailViews.delete(key);
  savedMailViews.set(key, view);
  if (savedMailViews.size > 20) {
    const oldest = savedMailViews.keys().next().value;
    if (oldest !== undefined) savedMailViews.delete(oldest);
  }
}

export function getSessionMailSelection(userID: string): MailSelection | null {
  return sessionMailSelections.get(userID) ?? null;
}

export function setSessionMailSelection(userID: string, selection: MailSelection) {
  sessionMailSelections.set(userID, selection);
}

export function clearMailSessionViews(userID: string) {
  sessionMailSelections.delete(userID);
  const prefix = `${userID}:`;
  for (const key of savedMailViews.keys()) {
    if (key.startsWith(prefix)) savedMailViews.delete(key);
  }
}

/**
 * The account whose Inbox should open by default before the User picks a view:
 * the configured startup account when set, otherwise the sole connected account.
 */
export function defaultInboxAccount(
  accounts: MailAccount[],
  startupAccountID = '',
): MailAccount | undefined {
  if (startupAccountID) return accounts.find((a) => a.id === startupAccountID);
  return accounts.length === 1 ? accounts[0] : undefined;
}

/**
 * Where Mail opens before the User picks anything: the configured startup
 * account's Inbox when set and available, otherwise All Inboxes when two or
 * more accounts are connected, or the sole account's Inbox (All Inboxes until
 * its folders have synced). Falls back quietly to All Inboxes if a saved
 * startup account was removed or has no Inbox folder.
 */
export function defaultMailSelection(
  accounts: MailAccount[],
  folders: MailFolder[],
  startupAccountID = '',
): MailSelection {
  const target = defaultInboxAccount(accounts, startupAccountID);
  if (target) {
    const inbox = folders.find((f) => f.account_id === target.id && f.role === 'inbox');
    if (inbox) return { kind: 'folder', id: inbox.id };
  }
  return { kind: 'unified', id: 'all_inboxes' };
}

/**
 * True when the default Inbox account was seen pending its first sync, has now
 * recorded `last_synced_at`, still has no Inbox in `folders`, and has not yet
 * triggered its one-time post-sync folder refetch.
 */
export function needsPostSyncFolderCheck(options: {
  target: MailAccount | undefined;
  folders: MailFolder[];
  hasPickedSelection: boolean;
  pendingTargetID: string | null;
  postSyncCheckedID: string | null;
}): boolean {
  const { target, folders, hasPickedSelection, pendingTargetID, postSyncCheckedID } = options;
  if (hasPickedSelection || !target) return false;
  if (pendingTargetID !== target.id || postSyncCheckedID === target.id) return false;
  if (!target.last_synced_at) return false;
  return !folders.some((f) => f.account_id === target.id && f.role === 'inbox');
}

/**
 * True while Mail is still waiting for the default Inbox account's first sync
 * or one-time post-sync folder refetch to deliver its Inbox, so the list does
 * not load All Inboxes only to unmount and reload Inbox moments later.
 */
export function waitingForDefaultInbox(options: {
  accounts: MailAccount[];
  folders: MailFolder[];
  startupAccountID: string;
  selection: MailSelection;
  hasPickedSelection: boolean;
  syncFailed: boolean;
  postSyncFoldersPending?: boolean;
}): boolean {
  const {
    accounts,
    folders,
    startupAccountID,
    selection,
    hasPickedSelection,
    syncFailed,
    postSyncFoldersPending = false,
  } = options;
  if (hasPickedSelection) return false;
  if (selection.kind !== 'unified' || selection.id !== 'all_inboxes') return false;
  const target = defaultInboxAccount(accounts, startupAccountID);
  if (!target) return false;
  if (folders.some((f) => f.account_id === target.id && f.role === 'inbox')) return false;
  return (
    postSyncFoldersPending ||
    (target.state === 'pending' && !target.last_synced_at && !syncFailed)
  );
}

/**
 * Identifies the current list scope for row selection and Undo restore.
 * Uses `'default'` whenever the User has not explicitly picked a view so
 * automatic default-view transitions (such as `all_inboxes` -> a single
 * account's `Inbox` if folders arrive late after a failed or retried sync)
 * keep row selection and Undo's open-message restore intact.
 */
export function mailSelectionScopeKey({
  validPickedSelection,
  selection,
  searchActive,
  filtersOnList,
  filter,
  grouping,
  sort,
}: {
  validPickedSelection: MailSelection | null;
  selection: MailSelection;
  searchActive: boolean;
  filtersOnList: boolean;
  filter: string;
  grouping: boolean;
  sort?: 'default' | 'newest';
}): string {
  const selectionViewKey = validPickedSelection === null
    ? 'default'
    : validPickedSelection.kind === 'scheduled'
      ? 'scheduled'
      : validPickedSelection.kind === 'follow_ups'
        ? 'follow_ups'
        : `${validPickedSelection.kind}:${validPickedSelection.id}`;
  const sortSuffix = sort === 'newest' ? ':newest' : '';
  return searchActive
    ? `search:${filtersOnList ? `${selectionViewKey}:` : ''}${filter.trim()}`
    : selection.kind === 'scheduled'
      ? 'scheduled'
      : selection.kind === 'follow_ups'
        ? 'follow_ups'
        : `${selectionViewKey}:${grouping}${sortSuffix}`;
}

/** Drag-and-drop wiring for Unified sidebar items (such as Starred). */
export interface UnifiedNavDrop {
  dragging: boolean;
  evaluate: (view: UnifiedNavID) => MailDropVerdict;
  onDrop: (view: UnifiedNavID) => void;
}

/** The sidebar section that lists the unified views. */
export function MailUnifiedNav({
  selected,
  unreadCount,
  draftsCount = 0,
  snoozedCount = 0,
  followUpsDueCount = 0,
  badgeMode = 'dot',
  scheduledCount = 0,
  onSelect,
  drop,
}: {
  selected: UnifiedNavID | null;
  unreadCount: number;
  // Every unsent draft, Outpost's and the providers'.
  draftsCount?: number;
  // Every snoozed conversation, in every account's Snoozed folder.
  snoozedCount?: number;
  // Due Follow-up Reminders (only due_count > 0 triggers an indicator).
  followUpsDueCount?: number;
  // Workspace-wide badge display preference for Follow-ups indicator.
  badgeMode?: MailBadgeMode;
  // Every message scheduled to send later.
  scheduledCount?: number;
  onSelect: (view: UnifiedNavID) => void;
  drop?: UnifiedNavDrop;
}) {
  const [dropTarget, setDropTarget] = useState<{ id: UnifiedNavID; state: MailDropState } | null>(null);
  const dropDepth = useRef<{ id: UnifiedNavID | ''; depth: number }>({ id: '', depth: 0 });
  const dragging = drop?.dragging ?? false;

  useEffect(() => {
    if (dragging) return;
    dropDepth.current = { id: '', depth: 0 };
    setDropTarget(null);
  }, [dragging]);

  return (
    <nav className="mail-nav-section" aria-label="Unified views">
      <h2 className="mail-nav-heading">Unified</h2>
      <ul className="mail-nav-list">
        {unifiedViews.map(({ id, label, icon: Icon }) => {
          const count =
            id === 'all_inboxes'
              ? unreadCount
              : id === 'drafts'
                ? draftsCount
                : id === 'snoozed'
                  ? snoozedCount
                  : id === 'scheduled'
                    ? scheduledCount
                    : 0;
          const followUpBadge =
            id === 'follow_ups' ? followUpNavBadge(followUpsDueCount, badgeMode) : null;
          const dropState = dropTarget?.id === id ? dropTarget.state : undefined;
          return (
            <li key={id}>
              <button
                type="button"
                className="mail-nav-item"
                data-unified-view={id}
                data-drop={dropState}
                data-follow-up-due={followUpBadge && followUpBadge.kind !== 'none' ? 'true' : undefined}
                aria-current={selected === id ? 'page' : undefined}
                onClick={() => onSelect(id)}
                onDragEnter={(e) => {
                  if (!drop || !isMailRowsDrag(e)) return;
                  const verdict = drop.evaluate(id);
                  if (verdict.status === 'noop') return;
                  e.preventDefault();
                  const d = dropDepth.current;
                  dropDepth.current = { id, depth: d.id === id ? d.depth + 1 : 1 };
                  const state: MailDropState = verdict.status === 'valid' ? 'true' : 'invalid';
                  setDropTarget((cur) => (cur?.id === id && cur.state === state ? cur : { id, state }));
                }}
                onDragOver={(e) => {
                  if (!drop || !isMailRowsDrag(e)) return;
                  const verdict = drop.evaluate(id);
                  if (verdict.status === 'noop') {
                    setDropTarget((cur) => (cur?.id === id ? null : cur));
                    e.dataTransfer.dropEffect = 'none';
                    return;
                  }
                  e.preventDefault();
                  e.dataTransfer.dropEffect = verdict.status === 'valid' && verdict.action === 'flag' ? 'copy' : 'move';
                  const state: MailDropState = verdict.status === 'valid' ? 'true' : 'invalid';
                  setDropTarget((cur) => (cur?.id === id && cur.state === state ? cur : { id, state }));
                }}
                onDragLeave={(e) => {
                  if (e.relatedTarget instanceof Node && e.currentTarget.contains(e.relatedTarget)) return;
                  const d = dropDepth.current;
                  if (d.id === id && d.depth > 1) {
                    d.depth -= 1;
                    return;
                  }
                  if (d.id === id) dropDepth.current = { id: '', depth: 0 };
                  setDropTarget((cur) => (cur?.id === id ? null : cur));
                }}
                onDrop={(e) => {
                  dropDepth.current = { id: '', depth: 0 };
                  setDropTarget(null);
                  if (!drop || !isMailRowsDrag(e)) return;
                  const verdict = drop.evaluate(id);
                  if (verdict.status === 'noop') return;
                  e.preventDefault();
                  drop.onDrop(id);
                }}
              >
                <Icon size={16} strokeWidth={1.5} aria-hidden="true" />
                <span className="mail-nav-label">{label}</span>
                {followUpBadge ? (
                  followUpBadge.kind === 'dot' ? (
                    <>
                      <span
                        className="mail-nav-dot"
                        data-testid="mail-follow-ups-badge-dot"
                        aria-hidden="true"
                      />
                      <span className="sr-only">{followUpBadge.ariaLabel}</span>
                    </>
                  ) : followUpBadge.kind === 'count' ? (
                    <span
                      className="mail-nav-count mail-follow-up-nav-count"
                      data-testid="mail-follow-ups-badge-count"
                      aria-label={followUpBadge.ariaLabel}
                    >
                      {followUpBadge.text}
                    </span>
                  ) : null
                ) : count > 0 ? (
                  <span className="mail-nav-count">{count}</span>
                ) : null}
              </button>
            </li>
          );
        })}
      </ul>
    </nav>
  );
}
