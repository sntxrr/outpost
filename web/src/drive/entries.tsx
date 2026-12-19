import { ArrowDown, ArrowUp, Ellipsis, Star } from 'lucide-react';
import { useRef, type DragEvent, type ReactNode } from 'react';
import type { SelectionController } from '../components/selection';
import { ContextMenu } from '../components/ui/context-menu';
import { IconButton, Tip } from '../components/ui/icon-button';
import { Menu, MenuTrigger } from '../components/ui/menu';
import { TagPillList } from '../components/ui/tag-pill-list';
import { fileKind, fileKindLabel } from './file-kind';
import type { DriveOrder, DriveSort, Item } from './listing';
import { nameEditorFocus } from './name-editor';
import type { DropTargetProps } from './transfer';
import type { Layout } from './view-state';
import { defaultOrder, listTime, sizeLabel } from './views';

export type DropTarget = (folder?: string, ancestors?: readonly string[], scope?: string) => DropTargetProps;

export type DriveEntrySelection = Pick<
  SelectionController<Item>,
  'selectedIds' | 'setSingle' | 'touchMode' | 'getItemProps'
>;

type EntryProps = {
  selection: DriveEntrySelection;
  items: Item[]; label: string; layout: Layout; sort: DriveSort; order: DriveOrder;
  contextActions: ReactNode;
  toggleStar: (item: Item) => void; starsPending: boolean;
  startDrag: (event: DragEvent, item: Item) => void; endDrag: () => void;
  dropTarget: DropTarget; ancestors: readonly string[];
  readOnly?: boolean;
  renderName: (item: Item) => ReactNode;
  setSort: (sort: DriveSort, order: DriveOrder) => void;
  /** The item whose name is being edited in place; its row does not drag. */
  editingID?: string;
  /** A draft row (a new folder's name editor) shown first. */
  draft?: ReactNode;
  /** Phone rows: the name over its size or date and a ⋯ button. */
  compact?: boolean;
  /** Lets go of a row its ⋯ menu selected, once the menu closes (see DriveRowMenu). */
  releaseAfterMenu?: (id: string) => void;
  /** Optional handler invoked when a user clicks a compact tag pill on a row or card. */
  onTagClick?: (tag: string) => void;
};

/**
 * The ⋯ button on a row or card: the same actions as its right-click menu.
 * Opening it selects the row, since the actions work on the selection. With
 * `release`, a row the menu selected is let go again as the menu closes.
 */
export function DriveRowMenu({ item, selectedIds, setSingle, actions, release }: {
  item: Item;
  selectedIds: DriveEntrySelection['selectedIds'];
  setSingle: DriveEntrySelection['setSingle'];
  actions: ReactNode;
  release?: (id: string) => void;
}) {
  const selectedByMenu = useRef(false);
  return (
    <Menu side="bottom" label={'Actions for ' + item.name} finalFocus={nameEditorFocus}
      popupProps={{ 'data-testid': 'drive-row-menu' }}
      onOpenChange={(open) => {
        if (open) {
          selectedByMenu.current = !selectedIds.has(item.id);
          if (selectedByMenu.current) setSingle(item.id);
        } else if (selectedByMenu.current) {
          selectedByMenu.current = false;
          release?.(item.id);
        }
      }}
      trigger={<MenuTrigger render={<IconButton icon={Ellipsis} label="More actions" aria-label={'Actions for ' + item.name}
        className="drive-row-menu" />} />}>
      {actions}
    </Menu>
  );
}

export function DriveEntries({
  items, label, layout, sort, order, selection, contextActions, toggleStar, starsPending,
  startDrag, endDrag, dropTarget, ancestors, readOnly = false, renderName, setSort, editingID, draft, compact = false, releaseAfterMenu, onTagClick,
}: EntryProps) {
  function rejectDrop(event: DragEvent) {
    // A drop over an unwritable folder must not fall through to the containing folder.
    event.preventDefault();
    event.stopPropagation();
    event.dataTransfer.dropEffect = 'none';
  }

  function entryProps(item: Item) {
    const folderTarget = item.kind === 'folder' && !readOnly
      ? (item.hidden ? { onDragOver: rejectDrop, onDrop: rejectDrop } : dropTarget(item.id, ancestors))
      : {};
    return {
      ...folderTarget,
      draggable: !readOnly && !item.hidden && item.id !== editingID,
      'data-drive-item': item.id,
      ...selection.getItemProps(item),
      ...(readOnly ? {} : {
        onDragStart: (event: DragEvent) => startDrag(event, item),
        onDragEnd: endDrag,
      }),
    };
  }

  function star(item: Item) {
    return (
      <Tip label={item.starred ? 'Unstar' : 'Star'}>
        <button type="button" className="icon-button drive-star" aria-label={'Star ' + item.name}
          aria-pressed={item.starred} aria-disabled={starsPending} onClick={() => { if (!starsPending) toggleStar(item); }}>
          <Star size={16} strokeWidth={1.5} aria-hidden="true" />
        </button>
      </Tip>
    );
  }

  function renderEntries() {
    if (layout === 'grid') {
      return (
        <ul className="drive-grid" aria-label={label + ' grid'}>
          {draft && <li className="drive-card drive-draft">{draft}</li>}
          {items.map((item) => (
            <li key={item.id} className="drive-card" {...entryProps(item)}>
              <div className="drive-card-actions">
                {star(item)}
                <DriveRowMenu item={item} selectedIds={selection.selectedIds} setSingle={selection.setSingle} actions={contextActions} release={releaseAfterMenu} />
              </div>
              {renderName(item)}
              {item.id !== editingID && item.tags && item.tags.length > 0 && (
                <TagPillList
                  tags={item.tags}
                  maxVisible={2}
                  onTagClick={onTagClick}
                  className="drive-card-tags"
                  testID={`drive-item-tags-${item.id}`}
                />
              )}
            </li>
          ))}
        </ul>
      );
    }

    function sortState(column: DriveSort) {
      if (sort === column) return order === 'asc' ? 'ascending' as const : 'descending' as const;
    }

    function header(column: DriveSort, text: string) {
      return (
        <th scope="col" aria-sort={sortState(column)} className="drive-sort-header">
          <button type="button" aria-description="Sortable"
            onClick={() => setSort(column, sort === column ? (order === 'asc' ? 'desc' : 'asc') : defaultOrder(column))}>
            {text}
            <span className="drive-sort-icon" aria-hidden="true">
              {sort === column && (order === 'asc' ? <ArrowUp size={14} strokeWidth={1.75} /> : <ArrowDown size={14} strokeWidth={1.75} />)}
            </span>
          </button>
        </th>
      );
    }

    if (compact) {
      // One column of two-line rows: sorting lives in the header's menu, so the column headers are for screen readers only.
      return (
        <div className="drive-table-scroll" role="region" aria-label={label + ' contents'} tabIndex={0}>
          <table className="drive-table" data-compact="" data-selecting={selection.touchMode || undefined}>
            <caption className="sr-only">{label} list</caption>
            <thead className="drive-compact-head">
              <tr>
                <th scope="col">Name</th>
                <th scope="col"><span className="sr-only">Actions</span></th>
              </tr>
            </thead>
            <tbody>
              {draft && <tr className="drive-draft"><td>{draft}</td><td /></tr>}
              {items.map((item) => (
                <tr key={item.id} {...entryProps(item)}>
                  <td className="drive-compact-cell">
                    {renderName(item)}
                    <span className="drive-row-meta">
                      {sizeLabel(item)}{sizeLabel(item) && item.modified_at && ' · '}
                      {listTime(item.modified_at)}
                    </span>
                    {item.id !== editingID && item.tags && item.tags.length > 0 && (
                      <TagPillList
                        tags={item.tags}
                        maxVisible={2}
                        onTagClick={onTagClick}
                        className="drive-compact-tags"
                        testID={`drive-item-tags-${item.id}`}
                      />
                    )}
                  </td>
                  <td className="drive-compact-end">
                    <DriveRowMenu item={item} selectedIds={selection.selectedIds} setSingle={selection.setSingle} actions={contextActions} release={releaseAfterMenu} />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      );
    }

    return (
      <div className="drive-table-scroll" role="region" aria-label={label + ' contents'} tabIndex={0}>
        <table className="drive-table">
          <caption className="sr-only">{label} list</caption>
          <thead>
            <tr>
              {header('name', 'Name')}
              {header('type', 'Kind')}
              {header('size', 'Size')}
              {header('modified', 'Modified')}
              <th scope="col"><span className="sr-only">Actions</span></th>
            </tr>
          </thead>
          <tbody>
            {draft && (
              <tr className="drive-draft">
                <td>{draft}</td>
                <td className="drive-kind-cell">{fileKindLabel('folder')}</td>
                <td /><td /><td />
              </tr>
            )}
            {items.map((item) => (
              <tr key={item.id} {...entryProps(item)}>
                <td>
                  <div className="drive-row-name-cell">
                    {renderName(item)}
                    {item.id !== editingID && item.tags && item.tags.length > 0 && (
                      <TagPillList
                        tags={item.tags}
                        maxVisible={3}
                        onTagClick={onTagClick}
                        className="drive-row-tags"
                        testID={`drive-item-tags-${item.id}`}
                      />
                    )}
                  </div>
                </td>
                <td className="drive-kind-cell">{fileKindLabel(fileKind(item))}</td>
                <td>{sizeLabel(item)}</td>
                <td>{listTime(item.modified_at)}</td>
                <td><div className="drive-row-end">
                  {star(item)}
                  <DriveRowMenu item={item} selectedIds={selection.selectedIds} setSingle={selection.setSingle} actions={contextActions} />
                </div></td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    );
  }

  return (
    <DriveEntryContextMenu
      selectedIds={selection.selectedIds}
      setSingle={selection.setSingle}
      actions={contextActions}
      suppressTouch={compact}
    >
      {renderEntries()}
    </DriveEntryContextMenu>
  );
}

/**
 * Right-click opens a row's actions via the shared selection-aware ContextMenu.
 * Shift+right-click and editable text fields (such as inline rename inputs)
 * keep the browser's own context menu. Touch long-press is owned by the shared
 * selection controller, so touch context opens are cancelled.
 */
export function DriveEntryContextMenu({ selectedIds, setSingle, actions, children, suppressTouch = false }: {
  selectedIds: DriveEntrySelection['selectedIds'];
  setSingle: DriveEntrySelection['setSingle'];
  actions: ReactNode;
  children: ReactNode;
  suppressTouch?: boolean;
}) {
  return (
    <ContextMenu
      selection={{ selectedIds, setSingle }}
      triggerClassName="drive-entry-list"
      label="Drive item actions"
      suppressTouch={suppressTouch}
      ignoreTouchEvents
      focusSelector=".drive-item-name"
      finalFocus={(state) => {
        const editorInput = document.querySelector<HTMLElement>('.drive-name-editor input');
        if (editorInput) return editorInput;
        const itemLink = state?.element.querySelector<HTMLElement>('.drive-item-name');
        return itemLink?.isConnected ? itemLink : true;
      }}
      resolveTarget={(event) => {
        const target = event.target;
        const el = target instanceof Element ? target : target instanceof Node ? target.parentElement : null;
        const row = el?.closest<HTMLElement>('[data-drive-item]') ?? null;
        const id = row?.dataset.driveItem;
        return row && id ? { id, element: row, target: id } : null;
      }}
      renderMenu={() => actions}
    >
      {children}
    </ContextMenu>
  );
}
