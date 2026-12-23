import { useEffect, useMemo, useRef, useState, type MouseEvent } from 'react';
import {
  Archive,
  ChevronDown,
  ChevronRight,
  Clock,
  Ellipsis,
  FileText,
  Folder,
  FolderPlus,
  Inbox,
  Send,
  ShieldAlert,
  Trash2,
} from 'lucide-react';
import {
  ContextMenu,
  ContextMenuActionList,
  defineContextMenuActions,
} from '../components/ui/context-menu';
import { IconButton, Tip } from '../components/ui/icon-button';
import { Menu, MenuTrigger } from '../components/ui/menu';
import type { MailFolder } from './api';
import { folderIsProtected } from './folder-manage-api';
import { isMailRowsDrag, type MailDropState, type MailDropVerdict } from './mail-drag';
import { useStackedViewport } from './reading-split';

const ROLE_ORDER = ['inbox', 'snoozed', 'drafts', 'sent', 'archive', 'spam', 'trash'] as const;

const ROLE_LABELS: Record<string, string> = {
  inbox: 'Inbox',
  snoozed: 'Snoozed',
  drafts: 'Drafts',
  sent: 'Sent',
  archive: 'Archive',
  spam: 'Spam',
  trash: 'Trash',
};

export function folderIcon(role?: string) {
  switch (role) {
    case 'inbox': return Inbox;
    case 'snoozed': return Clock;
    case 'drafts': return FileText;
    case 'sent': return Send;
    case 'archive': return Archive;
    case 'trash': return Trash2;
    case 'spam': return ShieldAlert;
    default: return Folder;
  }
}

export function folderLabel(folder: MailFolder): string {
  return (folder.role && ROLE_LABELS[folder.role]) || folder.display_name;
}

type FolderNode = { folder: MailFolder; children: FolderNode[] };

function roleRank(role?: string): number {
  const i = ROLE_ORDER.indexOf((role ?? '') as (typeof ROLE_ORDER)[number]);
  return i < 0 ? ROLE_ORDER.length : i;
}

const byName = (a: FolderNode, b: FolderNode) =>
  a.folder.display_name.localeCompare(b.folder.display_name, undefined, { sensitivity: 'base', numeric: true });

/**
 * Builds the account's folder tree. Folders with a role are lifted to the
 * top in role order, wherever they sit on the server (Gmail keeps them under
 * "[Gmail]"). A container folder that cannot be opened and has nothing left
 * under it is dropped.
 */
export function buildFolderTree(folders: MailFolder[]): FolderNode[] {
  const nodes = new Map<string, FolderNode>();
  for (const f of folders) nodes.set(f.id, { folder: f, children: [] });
  const roots: FolderNode[] = [];
  for (const node of nodes.values()) {
    const parent = node.folder.parent_id ? nodes.get(node.folder.parent_id) : undefined;
    if (node.folder.role || !parent) roots.push(node);
    else parent.children.push(node);
  }
  const prune = (list: FolderNode[]): FolderNode[] =>
    list
      .map((n) => ({ ...n, children: prune(n.children).sort(byName) }))
      .filter((n) => n.folder.selectable || n.children.length > 0);
  return prune(roots).sort((a, b) => roleRank(a.folder.role) - roleRank(b.folder.role) || byName(a, b));
}

/**
 * Returns the ancestor folder IDs that must be expanded in the rendered tree to
 * reveal `id`. Stops whenever `cur.role` is truthy so lifted role folders (and
 * custom folders nested beneath them) on `INBOX.`-namespace servers never
 * expand `Inbox`.
 */
export function ancestorIDs(folders: MailFolder[], id: string | undefined): Set<string> {
  const byID = new Map(folders.map((f) => [f.id, f]));
  const out = new Set<string>();
  let cur = id ? byID.get(id) : undefined;
  while (cur && !cur.role && cur.parent_id && !out.has(cur.parent_id)) {
    out.add(cur.parent_id);
    cur = byID.get(cur.parent_id);
  }
  return out;
}

/** New folder, Rename, Delete, Empty Drafts/Trash/Spam and dropping messages, for one account's tree. */
export interface FolderTreeManage {
  onNewFolder: (parent?: MailFolder) => void;
  onRename: (folder: MailFolder) => void;
  onDelete: (folder: MailFolder) => void;
  onEmpty: (folder: MailFolder) => void;
  /** Total unsent drafts (local + remote) for this account, so Empty Drafts reflects local drafts too. */
  draftsCount?: number;
  /** Whether mail rows are currently being dragged. */
  dragging: boolean;
  /** The folder the listed messages are in, which does not take them back. */
  dragFromFolderID?: string;
  /** Evaluates whether the folder accepts, refuses, or ignores the active mail drag. */
  evaluateDrop: (folder: MailFolder) => MailDropVerdict;
  onDropRows: (folder: MailFolder) => void;
  /** How many rows are checked, when they all belong to checkedAccountID. */
  checkedCount: number;
  checkedAccountID: string | null;
  /** Moves the checked rows into the folder: the keyboard way to drop them. */
  onMoveChecked: (folder: MailFolder) => void;
}

/** Target context shared by a folder's `⋯` menu and right-click context menu. */
export interface MailFolderMenuTarget {
  folder: MailFolder;
  protected: boolean;
  canEmpty: boolean;
  /** Count of removable items in this folder (for Drafts, includes local Outpost drafts). */
  emptyCount?: number;
  checkedCount: number;
  takesChecked: boolean;
  onMoveChecked: () => void;
  onNewFolderInside: () => void;
  onRename: () => void;
  onDelete: () => void;
  onEmpty: () => void;
}

/**
 * Shared declarative action table for Mail sidebar folder `⋯` and right-click
 * menus. Adding folder actions here updates both menus in one place.
 */
export const mailFolderMenuActions = defineContextMenuActions<MailFolderMenuTarget>([
  {
    id: 'move-checked',
    label: ({ target }) => `Move ${target.checkedCount} selected here`,
    scope: 'any',
    visible: ({ target }) => target.takesChecked,
    onSelect: ({ target }) => target.onMoveChecked(),
  },
  {
    id: 'new-folder-inside',
    label: 'New folder inside',
    scope: 'any',
    onSelect: ({ target }) => target.onNewFolderInside(),
  },
  {
    id: 'rename',
    label: 'Rename',
    scope: 'any',
    visible: ({ target }) => !target.protected,
    onSelect: ({ target }) => target.onRename(),
  },
  {
    id: 'delete',
    label: 'Delete permanently',
    scope: 'any',
    tone: 'danger',
    separatorBefore: true,
    visible: ({ target }) => !target.protected,
    onSelect: ({ target }) => target.onDelete(),
  },
  {
    id: 'empty',
    label: ({ target }) =>
      target.folder.role === 'spam'
        ? 'Empty Spam'
        : target.folder.role === 'drafts'
          ? 'Empty Drafts'
          : 'Empty Trash',
    scope: 'any',
    tone: 'danger',
    separatorBefore: true,
    visible: ({ target }) => target.canEmpty,
    disabled: ({ target }) => (target.emptyCount ?? target.folder.total_count) === 0,
    onSelect: ({ target }) => target.onEmpty(),
  },
]);

function hasOpenDialog(): boolean {
  return Boolean(document.querySelector('dialog[open], [role="dialog"], [role="alertdialog"]'));
}

function MailFolderMoreMenu({
  label,
  buildTarget,
}: {
  label: string;
  buildTarget: (skipFinalFocus: () => void) => MailFolderMenuTarget;
}) {
  const skipFocusRef = useRef(false);
  const menuLabel = `Folder actions for ${label}`;
  return (
    <Menu
      side="bottom"
      align="end"
      sideOffset={4}
      label={menuLabel}
      onOpenChange={(open) => {
        if (open) skipFocusRef.current = false;
      }}
      finalFocus={() => {
        if (skipFocusRef.current) {
          skipFocusRef.current = false;
          return false;
        }
        return hasOpenDialog() ? false : true;
      }}
      trigger={
        <MenuTrigger
          render={
            <IconButton
              icon={Ellipsis}
              size={14}
              strokeWidth={1.75}
              label="Folder actions"
              aria-label={menuLabel}
              className="mail-folder-more"
            />
          }
        />
      }
    >
      <ContextMenuActionList
        entries={mailFolderMenuActions}
        context={{
          target: buildTarget(() => {
            skipFocusRef.current = true;
          }),
          count: 1,
        }}
      />
    </Menu>
  );
}

export function MailFolderTree({
  folders,
  selectedID,
  onSelect,
  manage,
}: {
  folders: MailFolder[];
  selectedID?: string;
  onSelect: (id: string) => void;
  manage?: FolderTreeManage;
}) {
  const compact = useStackedViewport();
  const tree = useMemo(() => buildFolderTree(folders), [folders]);
  const foldersByID = useMemo(() => new Map(folders.map((f) => [f.id, f])), [folders]);
  const [toggled, setToggled] = useState<Record<string, boolean>>({});
  const [dropTarget, setDropTarget] = useState<{ id: string; state: MailDropState } | null>(null);
  const contextSkipFocusRef = useRef(false);
  // Drag events cross the folder button's own children, and Chromium gives
  // them no relatedTarget, so a count of enters minus leaves says when the
  // pointer has really left the folder.
  const dropDepth = useRef({ id: '', depth: 0 });
  const dragging = manage?.dragging ?? false;

  useEffect(() => {
    if (dragging) return;
    dropDepth.current = { id: '', depth: 0 };
    setDropTarget(null);
  }, [dragging]);
  const openForSelection = useMemo(() => ancestorIDs(folders, selectedID), [folders, selectedID]);
  const ancestorKey = useMemo(() => [...openForSelection].sort().join('/'), [openForSelection]);

  // Navigating into a nested folder reveals it even if an ancestor was
  // collapsed by hand, and keeps those ancestors expanded when navigating back
  // up so double-clicking an ancestor cleanly collapses it.
  useEffect(() => {
    if (!selectedID || !ancestorKey) return;
    setToggled((prev) => {
      let changed = false;
      const next = { ...prev };
      for (const id of openForSelection) {
        if (next[id] !== true) {
          next[id] = true;
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  }, [selectedID, ancestorKey, openForSelection]);

  const isExpanded = (id: string) => toggled[id] ?? openForSelection.has(id);
  const toggleFolder = (id: string, nextExpanded: boolean) =>
    setToggled((prev) => ({ ...prev, [id]: nextExpanded }));

  function buildFolderMenuTarget(folder: MailFolder, skipFinalFocus: () => void): MailFolderMenuTarget {
    const takesChecked =
      !!manage &&
      manage.checkedCount > 0 &&
      manage.checkedAccountID === folder.account_id &&
      folder.selectable &&
      folder.role !== 'snoozed' &&
      folder.role !== 'drafts' &&
      folder.role !== 'sent' &&
      folder.id !== manage.dragFromFolderID;
    return {
      folder,
      protected: folderIsProtected(folder, folders),
      canEmpty: folder.selectable && (folder.role === 'trash' || folder.role === 'spam' || folder.role === 'drafts'),
      emptyCount: folder.role === 'drafts' ? (manage?.draftsCount ?? folder.total_count) : folder.total_count,
      checkedCount: manage?.checkedCount ?? 0,
      takesChecked,
      onMoveChecked: () => manage?.onMoveChecked(folder),
      onNewFolderInside: () => {
        skipFinalFocus();
        manage?.onNewFolder(folder);
      },
      onRename: () => {
        skipFinalFocus();
        manage?.onRename(folder);
      },
      onDelete: () => {
        skipFinalFocus();
        manage?.onDelete(folder);
      },
      onEmpty: () => {
        skipFinalFocus();
        manage?.onEmpty(folder);
      },
    };
  }

  function renderNodes(nodes: FolderNode[]) {
    return nodes.map(({ folder, children }) => {
      const Icon = folderIcon(folder.role);
      const label = folderLabel(folder);
      const branchID = `mail-folder-branch-${folder.id}`;
      const hasChildren = children.length > 0;
      const expanded = isExpanded(folder.id);
      const isSelected = selectedID === folder.id;
      const count = folder.unread_count > 0 ? <span className="mail-nav-count">{folder.unread_count}</span> : null;
      const dropState = dropTarget?.id === folder.id ? dropTarget.state : undefined;
      const handleDoubleClick = hasChildren
        ? (event: MouseEvent) => {
            if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
            event.preventDefault();
            toggleFolder(folder.id, !expanded);
          }
        : undefined;
      return (
        <li key={folder.id} className="mail-folder-node">
          <div
            className="mail-folder-row"
            data-folder-id={folder.id}
            data-active={isSelected ? 'true' : undefined}
            data-drop={dropState}
          >
            {hasChildren ? (
              <Tip label={`${expanded ? 'Collapse' : 'Expand'} ${label}`}>
                <button
                  type="button"
                  className="mail-folder-disclosure"
                  aria-expanded={expanded}
                  aria-controls={branchID}
                  aria-label={`${expanded ? 'Collapse' : 'Expand'} ${label}`}
                  onClick={() => toggleFolder(folder.id, !expanded)}
                >
                  {expanded ? (
                    <ChevronDown size={14} strokeWidth={1.75} aria-hidden="true" />
                  ) : (
                    <ChevronRight size={14} strokeWidth={1.75} aria-hidden="true" />
                  )}
                </button>
              </Tip>
            ) : (
              <span className="mail-folder-spacer" aria-hidden="true" />
            )}
            {folder.selectable ? (
              <button
                type="button"
                className="mail-nav-item"
                aria-current={isSelected ? 'page' : undefined}
                title={folder.role ? folder.imap_name : undefined}
                data-folder-id={folder.id}
                onClick={() => onSelect(folder.id)}
                onDoubleClick={handleDoubleClick}
                onDragEnter={(e) => {
                  if (!manage || !isMailRowsDrag(e)) return;
                  const verdict = manage.evaluateDrop(folder);
                  if (verdict.status === 'noop') return;
                  e.preventDefault();
                  const d = dropDepth.current;
                  dropDepth.current = { id: folder.id, depth: d.id === folder.id ? d.depth + 1 : 1 };
                  const state: MailDropState = verdict.status === 'valid' ? 'true' : 'invalid';
                  setDropTarget((cur) => (cur?.id === folder.id && cur.state === state ? cur : { id: folder.id, state }));
                }}
                onDragOver={(e) => {
                  if (!manage || !isMailRowsDrag(e)) return;
                  const verdict = manage.evaluateDrop(folder);
                  if (verdict.status === 'noop') {
                    setDropTarget((cur) => (cur?.id === folder.id ? null : cur));
                    e.dataTransfer.dropEffect = 'none';
                    return;
                  }
                  e.preventDefault();
                  // Keep dropEffect non-'none' on invalid targets so Chromium still fires
                  // onDrop to display the refusal explanation toast.
                  e.dataTransfer.dropEffect = 'move';
                  const state: MailDropState = verdict.status === 'valid' ? 'true' : 'invalid';
                  setDropTarget((cur) => (cur?.id === folder.id && cur.state === state ? cur : { id: folder.id, state }));
                }}
                onDragLeave={(e) => {
                  if (e.relatedTarget instanceof Node && e.currentTarget.contains(e.relatedTarget)) return;
                  const d = dropDepth.current;
                  if (d.id === folder.id && d.depth > 1) {
                    d.depth -= 1;
                    return;
                  }
                  if (d.id === folder.id) dropDepth.current = { id: '', depth: 0 };
                  setDropTarget((cur) => (cur?.id === folder.id ? null : cur));
                }}
                onDrop={(e) => {
                  dropDepth.current = { id: '', depth: 0 };
                  setDropTarget(null);
                  if (!manage || !isMailRowsDrag(e)) return;
                  const verdict = manage.evaluateDrop(folder);
                  if (verdict.status === 'noop') return;
                  e.preventDefault();
                  manage.onDropRows(folder);
                }}
              >
                <Icon size={16} strokeWidth={1.5} aria-hidden="true" />
                <span className="mail-nav-label">{label}</span>
                {count}
              </button>
            ) : (
              <span className="mail-nav-item mail-nav-item-static" onDoubleClick={handleDoubleClick}>
                <Icon size={16} strokeWidth={1.5} aria-hidden="true" />
                <span className="mail-nav-label">{label}</span>
              </span>
            )}
            {manage && (
              <MailFolderMoreMenu
                label={label}
                buildTarget={(skipFinalFocus) => buildFolderMenuTarget(folder, skipFinalFocus)}
              />
            )}
          </div>
          {hasChildren && (
            <ul id={branchID} className="mail-folder-branch" hidden={!expanded}>
              {renderNodes(children)}
            </ul>
          )}
        </li>
      );
    });
  }

  const items = (
    <>
      {renderNodes(tree)}
      {manage && (
        <li className="mail-folder-node">
          <button type="button" className="mail-folder-new" onClick={() => manage.onNewFolder()}>
            <FolderPlus size={16} strokeWidth={1.5} aria-hidden="true" />
            <span>New folder</span>
          </button>
        </li>
      )}
    </>
  );

  if (!manage) return items;

  return (
    <li className="mail-folder-tree-root" role="none">
      <ContextMenu<MailFolder>
        triggerClassName="mail-folder-tree-context"
        markTarget
        suppressTouch={compact}
        ignoreTouchEvents
        focusSelector="button.mail-nav-item"
        label={(state) => (state ? `Folder actions for ${folderLabel(state.target)}` : 'Folder actions')}
        onOpenChange={(open) => {
          if (open) contextSkipFocusRef.current = false;
        }}
        finalFocus={(state) => {
          if (contextSkipFocusRef.current) {
            contextSkipFocusRef.current = false;
            return false;
          }
          if (hasOpenDialog()) return false;
          const btn = state?.element.querySelector<HTMLElement>('button.mail-nav-item, .mail-folder-disclosure');
          return btn?.isConnected ? btn : true;
        }}
        resolveTarget={(event) => {
          const target = event.target;
          const el = target instanceof Element ? target : target instanceof Node ? target.parentElement : null;
          const row = el?.closest<HTMLElement>('.mail-folder-row[data-folder-id]') ?? null;
          const id = row?.dataset.folderId;
          if (!row || !id) return null;
          const folder = foldersByID.get(id);
          return folder ? { id, element: row, target: folder } : null;
        }}
        renderMenu={(state) => (
          <ContextMenuActionList
            entries={mailFolderMenuActions}
            context={{
              target: buildFolderMenuTarget(state.target, () => {
                contextSkipFocusRef.current = true;
              }),
              count: state.count,
            }}
          />
        )}
      >
        <ul className="mail-nav-list">{items}</ul>
      </ContextMenu>
    </li>
  );
}
