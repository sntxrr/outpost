import { Menu as BaseMenu } from '@base-ui/react/menu';
import { useQuery } from '@tanstack/react-query';
import { ArrowDownUp, Check, Info, LayoutGrid, List, X } from 'lucide-react';
import { useEffect, useRef, useSyncExternalStore, type ReactNode, type Ref } from 'react';
import { apiClient } from '../api/client';
import { requireData } from '../api/result';
import { IconButton } from '../components/ui/icon-button';
import { RelativeTime } from '../components/ui/relative-time';
import { Menu, MenuTrigger } from '../components/ui/menu';
import {
  formatDateTime,
  getDateTimePreferences,
  subscribeDateTimePreferences,
} from '../lib/date-time';
import type { NoteFolder } from '../notes/api';
import type { DriveOrder, DriveSort, Item } from './listing';
import { ShareLinkManager } from './shares';
import { DriveItemTagEditor } from './tag-picker';
import { formatSize } from './format-size';
import { fileKind, fileKindLabel } from './file-kind';
import { DriveThumbnail } from './thumbnails';
import type { FolderLayout, Layout } from './view-state';

export { formatSize };

const sizeFormat = new Intl.NumberFormat(undefined, { maximumFractionDigits: 1 });

function ModifiedTime({ value }: { value: string }) {
  const prefs = useSyncExternalStore(
    subscribeDateTimePreferences,
    getDateTimePreferences,
    getDateTimePreferences,
  );
  return <time dateTime={value}>{formatDateTime(value, prefs, { style: 'medium' }) || value}</time>;
}

/** The full date and time, for Details and the preview. */
export function modifiedTime(value?: string) {
  return value ? <ModifiedTime value={value} /> : null;
}

/** A list cell's date: "Today, 8:16 AM", "Yesterday" or a short date, with the full time on hover. */
export function listTime(value?: string) {
  return value ? <RelativeTime value={value} format="day" /> : null;
}

/**
 * The folder an item sits in, the one way Drive writes it, from All files as
 * the breadcrumb does: "All files › Documents › Reports", without the item's
 * own name.
 */
export function folderPath(path: string) {
  return ['All files', ...path.split('/').slice(0, -1)].join(' › ');
}

/** A folder's item count, as its Size cell and phone row show it. */
export function itemCountLabel(item: Item) {
  if (item.kind !== 'folder' || item.item_count === undefined) return null;
  if (item.item_count === 0) return 'Empty';
  return item.item_count === 1 ? '1 item' : sizeFormat.format(item.item_count) + ' items';
}

/** A row's size: bytes for a file, an item count for a folder. */
export function sizeLabel(item: Item) {
  return item.kind === 'file' ? formatSize(item.size_bytes) : itemCountLabel(item);
}

type DriveViewProps = {
  layout: Layout; folderLayout?: FolderLayout; effectiveLayout: Layout; fallback: Layout; showHidden: boolean; disabled: boolean;
  setFolderLayout: (layout: FolderLayout) => void; setFallback: (layout: Layout) => void; setHidden: (show: boolean) => void;
};

export function DriveViewMenu(props: DriveViewProps) {
  return (
    <Menu side="bottom" trigger={<MenuTrigger render={<IconButton icon={props.layout === 'grid' ? LayoutGrid : List} label="View" />} />}>
      <DriveViewChoices {...props} />
    </Menu>
  );
}

/** The View menu's choices, for a menu of their own or the phone header's one menu. */
export function DriveViewChoices({
  folderLayout, effectiveLayout, fallback, showHidden, disabled, setFolderLayout, setFallback, setHidden,
}: DriveViewProps) {
  return <>
    {folderLayout !== undefined && (
      <BaseMenu.RadioGroup value={folderLayout} onValueChange={(value) => setFolderLayout(value as FolderLayout)} aria-label="This folder">
        <div aria-hidden="true" className="drive-menu-label">This folder</div>
        <LayoutChoice disabled={disabled} value="default">Default ({effectiveLayout === 'grid' ? 'Grid' : 'List'})</LayoutChoice>
        <LayoutChoice disabled={disabled} value="list">List</LayoutChoice>
        <LayoutChoice disabled={disabled} value="grid">Grid</LayoutChoice>
      </BaseMenu.RadioGroup>
    )}
    <BaseMenu.RadioGroup value={fallback} onValueChange={(value) => setFallback(value as Layout)} aria-label="Default for other folders">
      <div aria-hidden="true" className="drive-menu-label">Default for other folders</div>
      <LayoutChoice disabled={disabled} value="list">List</LayoutChoice>
      <LayoutChoice disabled={disabled} value="grid">Grid</LayoutChoice>
    </BaseMenu.RadioGroup>
    <BaseMenu.Separator className="drive-menu-separator" />
    <BaseMenu.CheckboxItem className="menu-item drive-menu-choice" checked={showHidden} disabled={disabled} closeOnClick onCheckedChange={setHidden}>
      <span className="drive-menu-indicator"><BaseMenu.CheckboxItemIndicator><Check size={14} strokeWidth={1.75} aria-hidden="true" /></BaseMenu.CheckboxItemIndicator></span>
      Show hidden files
    </BaseMenu.CheckboxItem>
  </>;
}

const sortLabels: Record<DriveSort, string> = { name: 'Name', modified: 'Modified', size: 'Size', type: 'Kind' };

export function defaultOrder(sort: DriveSort): DriveOrder {
  return sort === 'modified' || sort === 'size' ? 'desc' : 'asc';
}

type DriveSortProps = { sort: DriveSort; order: DriveOrder; setSort: (sort: DriveSort, order: DriveOrder) => void };

/** The sort control for grid view; list view sorts from its column headers. */
export function DriveSortMenu(props: DriveSortProps) {
  return (
    <Menu side="bottom" trigger={<MenuTrigger render={<IconButton icon={ArrowDownUp} label="Sort" />} />}>
      <DriveSortChoices {...props} />
    </Menu>
  );
}

/** The Sort menu's choices, for a menu of their own or the phone header's one menu. */
export function DriveSortChoices({ sort, order, setSort }: DriveSortProps) {
  return <>
    <BaseMenu.RadioGroup value={sort} onValueChange={(value) => setSort(value as DriveSort, defaultOrder(value as DriveSort))} aria-label="Sort by">
      <div aria-hidden="true" className="drive-menu-label">Sort by</div>
      {(Object.keys(sortLabels) as DriveSort[]).map((value) => (
        <Choice key={value} value={value}>{sortLabels[value]}</Choice>
      ))}
    </BaseMenu.RadioGroup>
    <BaseMenu.Separator className="drive-menu-separator" />
    <BaseMenu.RadioGroup value={order} onValueChange={(value) => setSort(sort, value as DriveOrder)} aria-label="Order">
      <Choice value="asc">Ascending</Choice>
      <Choice value="desc">Descending</Choice>
    </BaseMenu.RadioGroup>
  </>;
}

function Choice({ value, children }: { value: string; children: ReactNode }) {
  return <BaseMenu.RadioItem value={value} className="menu-item drive-menu-choice" closeOnClick>
    <span className="drive-menu-indicator"><BaseMenu.RadioItemIndicator><Check size={14} strokeWidth={1.75} aria-hidden="true" /></BaseMenu.RadioItemIndicator></span>
    {children}
  </BaseMenu.RadioItem>;
}

export function DetailsButton({ detailsID, detailsOpen, toggleDetails, detailsButton, shortcut = 'i' }: {
  detailsID: string; detailsOpen: boolean; toggleDetails: () => void; detailsButton: Ref<HTMLButtonElement>; shortcut?: string;
}) {
  return <IconButton ref={detailsButton} icon={Info} label="Details" shortcut={shortcut} aria-expanded={detailsOpen}
    aria-controls={detailsOpen ? detailsID : undefined} onClick={toggleDetails} />;
}

function LayoutChoice({ value, disabled, children }: { value: FolderLayout; disabled: boolean; children: ReactNode }) {
  return <BaseMenu.RadioItem value={value} className="menu-item drive-menu-choice" disabled={disabled} closeOnClick>
    <span className="drive-menu-indicator"><BaseMenu.RadioItemIndicator><Check size={14} strokeWidth={1.75} aria-hidden="true" /></BaseMenu.RadioItemIndicator></span>
    {children}
  </BaseMenu.RadioItem>;
}

/*
 * Whether the user's last action was a pointer press rather than a key. Focus
 * that Details moves for a mouse or touch open shows no ring; a keyboard open
 * shows one. Chromium's own guess follows wherever focus was before, which a
 * menu that hands focus back can get wrong.
 */
let pointerLast = false;
if (typeof document !== 'undefined') {
  document.addEventListener('pointerdown', () => { pointerLast = true; }, { capture: true, passive: true });
  document.addEventListener('keydown', () => { pointerLast = false; }, { capture: true, passive: true });
}

export function DetailsInspector({ id, userID, item, noteFolders = [], close, onShare, footer }: {
  id: string; userID: string; item?: Item; noteFolders?: readonly NoteFolder[]; close: () => void; onShare?: (item: Item) => void; footer?: ReactNode;
}) {
  const heading = useRef<HTMLHeadingElement>(null);
  const metadata = useQuery({
    queryKey: ['drive', 'details-metadata', userID, item?.id, item?.hidden, item?.modified_at, item?.size_bytes],
    enabled: item?.kind === 'file',
    retry: false,
    queryFn: async ({ signal }) => requireData(await apiClient.GET('/api/v1/drive/items/{id}/metadata', {
      signal,
      params: { path: { id: item!.id }, query: item?.hidden ? { show_hidden: true } : undefined },
    })),
  }).data;
  // focusVisible is in Chromium but not yet in TypeScript's DOM types.
  useEffect(() => { heading.current?.focus({ focusVisible: !pointerLast } as FocusOptions); }, []);
  return (
    <aside id={id} className="drive-details" aria-labelledby={id + '-title'}>
      <header>
        <h3 id={id + '-title'} tabIndex={-1} ref={heading}>Details</h3>
        <IconButton icon={X} label="Close Details" onClick={close} />
      </header>
      {item ? (
        <>
          {metadata?.thumbnail_supported && <DriveThumbnail userID={userID} item={item} />}
          <dl>
            <div><dt>Name</dt><dd><bdi>{item.name}</bdi></dd></div>
            <div><dt>Location</dt><dd><bdi>{folderPath(item.path)}</bdi></dd></div>
            <div><dt>Kind</dt><dd>{fileKindLabel(fileKind(item))}</dd></div>
            {metadata?.category === 'image' && <div><dt>Format</dt><dd>{metadata.media_type}</dd></div>}
            {metadata?.width && metadata.height && (
              <div><dt>Dimensions</dt><dd>{metadata.width} × {metadata.height} px</dd></div>
            )}
            {item.kind === 'file' && <div><dt>Size</dt><dd>{formatSize(metadata?.size_bytes ?? item.size_bytes)}</dd></div>}
            {item.modified_at && <div><dt>Modified</dt><dd>{modifiedTime(item.modified_at)}</dd></div>}
          </dl>
          <DriveItemTagEditor userID={userID} item={item} noteFolders={noteFolders} />
          {!item.hidden && (
            <section className="drive-details-shares" aria-label="Share Links">
              <ShareLinkManager userID={userID} item={item} compact openDialog={onShare ? () => onShare(item) : undefined} />
            </section>
          )}
        </>
      ) : <p>Select one item to see its details.</p>}
      {footer}
    </aside>
  );
}
