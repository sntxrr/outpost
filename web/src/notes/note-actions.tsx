import { Check, Ellipsis } from 'lucide-react';
import { useRef, useState, type ReactNode } from 'react';
import {
  ContextMenu,
  ContextMenuActionList,
  defineContextMenuActions,
  resolveContextSelection,
  type ContextMenuSelection,
} from '../components/ui/context-menu';
import { IconButton } from '../components/ui/icon-button';
import { Menu, MenuRadioGroup, MenuRadioIndicator, MenuRadioItem, MenuSeparator, MenuTrigger } from '../components/ui/menu';
import type { ShareableItem } from '../drive/shares';

/** Drive item metadata a Note carries into the shared DriveShareDialog. */
export interface ShareableNote {
  id: string;
  name: string;
}

/** Whether a Note menu may offer Share (hidden in Recently deleted and when Admin has paused sharing). */
export function canShareNote({ sharingEnabled, deleted = false }: {
  sharingEnabled: boolean;
  deleted?: boolean;
}): boolean {
  return sharingEnabled && !deleted;
}

/** Maps a Note (ListedNote or NoteDocument) to the Drive item shape DriveShareDialog expects. */
export function noteToShareableItem(note: ShareableNote): ShareableItem {
  return {
    id: note.id,
    name: note.name,
    kind: 'file',
  };
}

/** What a note's ⋯ menu and right-click menu can do; a missing action leaves its item out. */
export interface NoteMenuActions {
  pinned: boolean;
  pin?: () => void;
  rename?: () => void;
  duplicate?: () => void;
  move?: () => void;
  share?: () => void;
  showInDrive?: () => void;
  addToNewTask?: () => void;
  addToExistingTask?: () => void;
  remove?: () => void;
  /** Styled or Raw, offered in the menu where the toolbar has no room for them (a phone). */
  mode?: { value: 'styled' | 'raw'; set: (mode: 'styled' | 'raw') => void };
}

/** Shared declarative action table for Notes row ⋯ and right-click menus. */
export const noteMenuActionTable = defineContextMenuActions<NoteMenuActions>([
  {
    id: 'pin',
    label: ({ target }) => (target.pinned ? 'Unpin' : 'Pin'),
    scope: 'batch',
    visible: ({ target }) => Boolean(target.pin),
    onSelect: ({ target }) => target.pin?.(),
  },
  {
    id: 'rename',
    label: 'Rename',
    scope: 'single',
    visible: ({ target }) => Boolean(target.rename),
    onSelect: ({ target }) => target.rename?.(),
  },
  {
    id: 'duplicate',
    label: 'Duplicate',
    scope: 'single',
    visible: ({ target }) => Boolean(target.duplicate),
    onSelect: ({ target }) => target.duplicate?.(),
  },
  {
    id: 'move',
    label: 'Move…',
    scope: 'batch',
    visible: ({ target }) => Boolean(target.move),
    onSelect: ({ target }) => target.move?.(),
  },
  {
    id: 'share',
    label: 'Share',
    scope: 'single',
    visible: ({ target }) => Boolean(target.share),
    onSelect: ({ target }) => target.share?.(),
  },
  {
    id: 'show-in-drive',
    label: 'Show in Drive',
    scope: 'single',
    visible: ({ target }) => Boolean(target.showInDrive),
    onSelect: ({ target }) => target.showInDrive?.(),
  },
  {
    id: 'add-to-tasks-new',
    label: 'Add to Tasks: New task',
    scope: 'single',
    separatorBefore: true,
    visible: ({ target }) => Boolean(target.addToNewTask),
    onSelect: ({ target }) => target.addToNewTask?.(),
  },
  {
    id: 'add-to-tasks-existing',
    label: 'Add to a task…',
    scope: 'single',
    visible: ({ target }) => Boolean(target.addToExistingTask),
    onSelect: ({ target }) => target.addToExistingTask?.(),
  },
  {
    id: 'remove',
    label: 'Delete',
    scope: 'batch',
    tone: 'danger',
    separatorBefore: true,
    visible: ({ target }) => Boolean(target.remove),
    onSelect: ({ target }) => target.remove?.(),
  },
]);

/** The menu's items, under a muted line naming the note they act on. */
export function NoteMenuItems({ title, actions, count = 1 }: {
  title?: string;
  actions: NoteMenuActions;
  count?: number;
}) {
  const { mode } = actions;
  return <>
    {title && <div className="notes-menu-heading" aria-hidden="true"><bdi>{title}</bdi></div>}
    {mode && <>
      <MenuRadioGroup value={mode.value}>
        {(['styled', 'raw'] as const).map((value) => (
          <MenuRadioItem key={value} value={value} className="menu-item" closeOnClick onClick={() => mode.set(value)}>
            <span className="menu-check"><MenuRadioIndicator><Check size={14} strokeWidth={1.75} aria-hidden="true" /></MenuRadioIndicator></span>
            {value === 'styled' ? 'Styled' : 'Raw Markdown'}
          </MenuRadioItem>
        ))}
      </MenuRadioGroup>
      <MenuSeparator className="menu-separator" />
    </>}
    <ContextMenuActionList entries={noteMenuActionTable} context={{ target: actions, count }} />
  </>;
}

/**
 * Rename moves focus into the note's title, which an open menu would not
 * allow, so it runs as the menu hands focus back, in place of that.
 */
function useRenameOnClose(actions: NoteMenuActions | undefined) {
  const pending = useRef<() => void>(null);
  const deferred = actions?.rename ? { ...actions, rename: () => { pending.current = actions.rename!; } } : actions;
  const finalFocus = (fallback: () => boolean | HTMLElement | null) => () => {
    const rename = pending.current;
    if (!rename) return fallback();
    pending.current = null;
    rename();
    return false;
  };
  return { deferred, finalFocus };
}

/**
 * The ⋯ button that opens a note's actions. `row` names the element around it
 * that the menu opens below, such as the list row it acts on, so the menu
 * leaves that row's outline in view.
 */
export function NoteMenuButton({ title, actions, className, onOpenChange, row }: {
  title: string; actions: NoteMenuActions; className?: string; onOpenChange?: (open: boolean) => void; row?: string;
}) {
  const label = `Actions for ${title}`;
  const { deferred, finalFocus } = useRenameOnClose(actions);
  const trigger = useRef<HTMLButtonElement>(null);
  return (
    <Menu side="bottom" label={label} onOpenChange={onOpenChange} finalFocus={finalFocus(() => true)}
      sideOffset={row ? 4 : undefined} anchor={row ? () => trigger.current?.closest(row) ?? trigger.current : undefined}
      trigger={<MenuTrigger ref={trigger} render={<IconButton icon={Ellipsis} label="More actions" aria-label={label} className={className} />} />}>
      <NoteMenuItems title={title} actions={deferred!} />
    </Menu>
  );
}

/**
 * Right-click on a note row opens the same actions as its ⋯ button via the
 * shared selection-aware ContextMenu. Shift+right-click and editable text
 * fields keep the browser's own context menu.
 */
export function NoteContextMenu({ actionsFor, selection, children }: {
  actionsFor: (id: string, count: number) => { title: string; actions: NoteMenuActions } | undefined;
  selection?: ContextMenuSelection;
  children: ReactNode;
}) {
  const [current, setCurrent] = useState<{ title: string; actions: NoteMenuActions }>();
  const { deferred, finalFocus } = useRenameOnClose(current?.actions);
  return (
    <ContextMenu<{ title: string; actions: NoteMenuActions }>
      selection={selection}
      triggerClassName="notes-list-context"
      markTarget
      focusSelector=".notes-list-link"
      label={(state) => (state ? `Actions for ${state.target.title}` : 'Note actions')}
      resolveTarget={(event) => {
        const target = event.target;
        const el = target instanceof Element ? target : target instanceof Node ? target.parentElement : null;
        const row = el?.closest<HTMLElement>('[data-note-id]') ?? null;
        const id = row?.dataset.noteId;
        if (!row || !id) return null;
        const count = selection ? resolveContextSelection(id, selection.selectedIds).effectiveCount : 1;
        const found = actionsFor(id, count);
        return found ? { id, element: row, target: found } : null;
      }}
      onOpenChange={(open, state) => {
        if (open && state) setCurrent(state.target);
      }}
      finalFocus={(state) =>
        finalFocus(() => {
          const link = state?.element.querySelector<HTMLElement>('.notes-list-link');
          return link?.isConnected ? link : true;
        })()
      }
      renderMenu={(state) =>
        deferred ? <NoteMenuItems title={state.target.title} actions={deferred} count={state.count} /> : null
      }
    >
      {children}
    </ContextMenu>
  );
}
